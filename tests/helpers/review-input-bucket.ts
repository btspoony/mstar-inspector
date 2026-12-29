import type { R2Bucket, R2Object, R2ObjectBody } from "@cloudflare/workers-types";
import type { D1Like } from "../../src/store/types";
import { readWorkflowInput } from "../../src/store/review-input-store";

/**
 * The private review-input bucket, in memory. Only the surface the store uses
 * exists (`put` with create-only, `get`, `delete`, `list`), so a test cannot
 * pass by exercising an operation production never performs.
 */
export type FakeReviewInputBucket = {
  bucket: R2Bucket;
  /** Every object this bucket holds, by key. */
  objects: Map<string, { bytes: Uint8Array; uploaded: Date }>;
  /** Write/replace an object directly, as a previous writer (or a corrupt one) left it. */
  seed(key: string, text: string, uploaded?: Date): void;
  keys(): string[];
  /** Fail every delete, as an R2 fault the retrying lane must survive. */
  failDelete: boolean;
  /** Fail every put, as an R2 fault that makes promotion unavailable. */
  failPut: boolean;
  /** Fail this many upcoming gets: a transient R2 fault the retrying reader must survive. */
  failGetTimes: number;
  /** Every get this bucket answered or rejected, counted. */
  getCalls: number;
  /** Fail deletes for exactly these keys: a per-object fault that must not stall the lane. */
  failDeleteKeys: Set<string>;
  /** Fail HEAD for exactly these keys: one unreadable candidate must not stall the page. */
  failHeadKeys: Set<string>;
  /**
   * Run inside a delete, before the keys are removed and awaited to completion:
   * the seam in which a publication lands AFTER the reaper's final re-check.
   */
  onDelete?: (keys: string[]) => void | Promise<void>;
  /**
   * Run inside a put, once the object has landed and before the call returns:
   * the seam for "the store handed this key back already old" and for a
   * concurrent settlement that lands before the pointer CAS.
   */
  onPut?: (key: string, bytes: Uint8Array) => void | Promise<void>;
  /** Run inside a head, before it reads: the seam a lands-after-the-CAS delete needs. */
  onHead?: (key: string) => void;
};

function objectOf(key: string, bytes: Uint8Array, uploaded: Date): R2Object {
  return {
    key,
    version: "1",
    size: bytes.byteLength,
    etag: key,
    httpEtag: key,
    uploaded,
    storageClass: "Standard",
  } as unknown as R2Object;
}

function bodyOf(key: string, bytes: Uint8Array, uploaded: Date): R2ObjectBody {
  return {
    ...objectOf(key, bytes, uploaded),
    bodyUsed: false,
    arrayBuffer: async () => bytes.slice().buffer,
    bytes: async () => bytes.slice(),
    text: async () => new TextDecoder().decode(bytes),
  } as unknown as R2ObjectBody;
}

function bytesOf(value: unknown): Uint8Array {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error("fake review-input bucket: unsupported value");
}

export function createFakeReviewInputBucket(): FakeReviewInputBucket {
  const objects: FakeReviewInputBucket["objects"] = new Map();
  const state: FakeReviewInputBucket = {
    bucket: undefined as unknown as R2Bucket,
    objects,
    seed: (key, text, uploaded = new Date()) => {
      objects.set(key, { bytes: new TextEncoder().encode(text), uploaded });
    },
    keys: () => [...objects.keys()].sort(),
    failDelete: false,
    failPut: false,
    failGetTimes: 0,
    getCalls: 0,
    failDeleteKeys: new Set(),
    failHeadKeys: new Set(),
    onDelete: undefined,
  };

  const bucket = {
    async put(key: string, value: unknown, options?: { onlyIf?: { etagDoesNotMatch?: string } }) {
      if (state.failPut) throw new Error("R2 put failed");
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      const bytes = bytesOf(value);
      const uploaded = new Date();
      objects.set(key, { bytes, uploaded });
      await state.onPut?.(key, bytes);
      return objectOf(key, bytes, uploaded);
    },
    async get(key: string) {
      state.getCalls += 1;
      if (state.failGetTimes > 0) {
        state.failGetTimes -= 1;
        throw new Error(`R2 get failed for ${key}`);
      }
      const held = objects.get(key);
      return held === undefined ? null : bodyOf(key, held.bytes, held.uploaded);
    },
    async head(key: string) {
      state.onHead?.(key);
      if (state.failHeadKeys.has(key)) throw new Error(`R2 head failed for ${key}`);
      const held = objects.get(key);
      return held === undefined ? null : objectOf(key, held.bytes, held.uploaded);
    },
    async delete(keys: string | string[]) {
      if (state.failDelete) throw new Error("R2 delete failed");
      const batch = Array.isArray(keys) ? keys : [keys];
      await state.onDelete?.(batch);
      for (const key of batch) {
        if (state.failDeleteKeys.has(key)) throw new Error(`R2 delete failed for ${key}`);
        objects.delete(key);
      }
    },
    async list(options?: { prefix?: string; limit?: number; startAfter?: string }) {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1_000;
      const matched = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix) && (options?.startAfter === undefined || key > options.startAfter))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const page = matched.slice(0, limit);
      const truncated = matched.length > page.length;
      return {
        objects: page.map(([key, held]) => objectOf(key, held.bytes, held.uploaded)),
        delimitedPrefixes: [],
        ...(truncated ? { truncated: true as const, cursor: page.at(-1)![0] } : { truncated: false as const }),
      };
    },
  } as unknown as R2Bucket;

  state.bucket = bucket;
  return state;
}

/** The exact input text the attempt's row points at, or null when it names none. */
export async function storedInputText(
  bucket: FakeReviewInputBucket,
  db: D1Like,
  attemptId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
    .bind(attemptId)
    .first<{ pointer: string | null }>();
  const held = row?.pointer == null ? undefined : bucket.objects.get(row.pointer);
  return held === undefined ? null : new TextDecoder().decode(held.bytes);
}

/** Remove the object the row still points at — bytes lost, pointer intact. */
export async function deleteStoredInput(
  bucket: FakeReviewInputBucket,
  db: D1Like,
  attemptId: string,
): Promise<void> {
  const row = await db
    .prepare("SELECT workflow_input_key AS pointer FROM review_attempt_handoffs WHERE attempt_id = ?")
    .bind(attemptId)
    .first<{ pointer: string | null }>();
  if (row?.pointer != null) bucket.objects.delete(row.pointer);
}

/**
 * The descriptor the sandbox received, resolved against the snapshot it points
 * at. Tests that assert SNAPSHOT-OWNED fields (recheck, prContext, seats,
 * recheck budget) use this; runtime-only fields stay on the descriptor.
 */
export async function resolvedRunnerInput(
  harness: {
    sandbox: { writtenInputJson?: string; lastAttemptId?: string; resolvedRunnerInput?: Record<string, unknown> };
    reviewInputBucket: FakeReviewInputBucket;
  },
  db: D1Like,
): Promise<Record<string, unknown>> {
  if (harness.sandbox.resolvedRunnerInput !== undefined) return harness.sandbox.resolvedRunnerInput;
  const written = harness.sandbox.writtenInputJson;
  if (written === undefined) {
    throw new Error("no runner input was written — the assertion would be vacuous");
  }
  const descriptor = JSON.parse(written) as Record<string, unknown>;
  // A legacy whole-document write has no artifact and is already complete.
  if (descriptor.artifact === undefined) return descriptor;
  const attemptId = harness.sandbox.lastAttemptId;
  if (attemptId === undefined) {
    throw new Error("the runner descriptor has no attempt marker, so its snapshot cannot be resolved");
  }
  const read = await readWorkflowInput(harness.reviewInputBucket.bucket, db, attemptId);
  if (read.kind !== "ok") throw new Error(`the runner snapshot is not readable: ${read.kind}`);
  const prepared = (JSON.parse(read.json) as { prepared?: Record<string, unknown> }).prepared ?? {};
  return {
    ...descriptor,
    recheck: prepared.recheckInput,
    recheckAssignmentMaxBytes: prepared.recheckAssignmentMaxBytes,
    prContext: prepared.prContext,
    ...(prepared.prChangedPaths === undefined ? {} : { prChangedPaths: prepared.prChangedPaths }),
    ...(prepared.ciStatus === undefined ? {} : { ciStatus: prepared.ciStatus }),
    ...(prepared.captureFailed === true || prepared.pendingApplyFailed === true
      ? { contextIncomplete: true }
      : {}),
    seats: (prepared.seatSelection as { seats?: unknown } | undefined)?.seats,
  };
}
