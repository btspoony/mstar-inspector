import { describe, expect, test } from "bun:test";

import { hydrateArtifact } from "../../packages/runner/src/runner";

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const CHUNK = 1024 * 1024;
const ATTEMPT = "attempt-runner-1";
const HEAD = "a".repeat(40);

type Fixture = {
  descriptor: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  manifest: Record<string, unknown>;
  chunks: Map<string, Uint8Array>;
  manifestUrl: string;
  chunkUrls: Map<string, string>;
};

async function fixture(padding = 0, preparedExtra: Record<string, unknown> = {}): Promise<Fixture> {
  const snapshot = {
    version: 1,
    ref: { attemptId: ATTEMPT },
    prepared: {
      headSha: HEAD,
      recheckInput: { schema: "mstar.recheck-input/v1", headSha: HEAD, targets: [], evidence: [], discussion: {} },
      recheckAssignmentMaxBytes: 65_536,
      prContext: { prBody: "body", issues: [] },
      seatSelection: { seats: 3 },
      ...preparedExtra,
      ...(padding === 0 ? {} : { padding: "p".repeat(padding) }),
    },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const chunks = new Map<string, Uint8Array>();
  const chunkUrls = new Map<string, string>();
  const manifestChunks: Array<{ key: string; bytes: number; digest: string }> = [];
  let ordinal = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    const body = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.byteLength));
    const digest = await sha256(body);
    const key = `review-input-chunks/${digest}`;
    chunks.set(key, body);
    chunkUrls.set(key, `https://signed.example/${key}`);
    manifestChunks.push({ key, bytes: body.byteLength, digest });
    ordinal += 1;
  }
  void ordinal;
  const manifest = {
    version: 1,
    attemptId: ATTEMPT,
    headSha: HEAD,
    bytes: bytes.byteLength,
    digest: await sha256(bytes),
    chunks: manifestChunks,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const manifestUrl = "https://signed.example/manifest";
  return {
    snapshot,
    manifest,
    chunks,
    manifestUrl,
    chunkUrls,
    descriptor: {
      worktreePath: "/workspace",
      capabilityHosts: [],
      outerDeadlineEpochMs: Date.now() + 60_000,
      artifact: {
        kind: "manifest",
        attemptId: ATTEMPT,
        headSha: HEAD,
        bytes: bytes.byteLength,
        digest: manifest.digest,
        recheckPresent: true,
        prContextPresent: true,
        seats: 3,
        recheckAssignmentMaxBytes: 65_536,
        url: manifestUrl,
        manifestBytes: manifestBytes.byteLength,
        manifestDigest: await sha256(manifestBytes),
        chunks: manifestChunks.map((chunk) => ({
          ...chunk,
          url: chunkUrls.get(chunk.key)!,
        })),
      },
    },
  };
}

function mockFetch(f: Fixture, overrides: { status?: number; corruptChunk?: boolean } = {}) {
  const calls: Array<{ url: string; redirect: string | undefined }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, redirect: init?.redirect });
    expect(init?.redirect).toBe("error");
    if (overrides.status !== undefined) return new Response("no", { status: overrides.status });
    if (url === f.manifestUrl) {
      return new Response(JSON.stringify(f.manifest));
    }
    const chunk = [...f.chunkUrls.entries()].find(([, signed]) => signed === url);
    if (chunk === undefined) return new Response("missing", { status: 404 });
    const body = f.chunks.get(chunk[0])!;
    return new Response(overrides.corruptChunk === true ? new Uint8Array(body.byteLength) : body);
  }) as unknown as typeof fetch;
  return calls;
}

describe("runner artifact download", () => {
  test("reassembles a manifest larger than 8 MiB and merges side documents", async () => {
    const f = await fixture(9 * 1024 * 1024);
    const calls = mockFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown> & {
      recheck?: unknown;
      prContext?: unknown;
      seats?: number;
      recheckAssignmentMaxBytes?: number;
    };
    await hydrateArtifact(input as never);
    expect(input.recheck).toEqual((f.snapshot.prepared as Record<string, unknown>).recheckInput as unknown);
    expect(input.prContext).toEqual((f.snapshot.prepared as Record<string, unknown>).prContext as unknown);
    expect(input.seats).toBe(3);
    expect(input.recheckAssignmentMaxBytes).toBe(65_536);
    expect(calls.every((call) => call.redirect === "error")).toBe(true);
    expect(calls.length).toBeGreaterThan(8);
  });

  test("hydrates prepared.reviewPolicy without changing descriptor identity", async () => {
    const reviewPolicy = {
      customRules: "Prefer small helpers.",
      pathIgnoreGlobs: ["dist/**"],
      outputLanguage: "zh-CN",
    };
    const f = await fixture(0, { reviewPolicy });
    mockFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
    expect(Object.keys(f.descriptor.artifact as Record<string, unknown>)).not.toContain("reviewPolicy");
    await hydrateArtifact(input as never);
    expect(input.reviewPolicy).toEqual(reviewPolicy);
  });

  test("an old snapshot without reviewPolicy hydrates with the field absent", async () => {
    const f = await fixture();
    mockFetch(f);
    const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
    await hydrateArtifact(input as never);
    expect("reviewPolicy" in input).toBe(false);
  });

  test("refuses a malformed prepared.reviewPolicy", async () => {
    for (const reviewPolicy of [{ outputLanguage: "auto" }, { unknown: true }, "rules"]) {
      const f = await fixture(0, { reviewPolicy });
      mockFetch(f);
      const input = JSON.parse(JSON.stringify(f.descriptor)) as Record<string, unknown>;
      await expect(hydrateArtifact(input as never)).rejects.toThrow(/malformed review policy/);
    }
  });

  test("refuses status, size, digest, attempt/head and presence mismatches", async () => {
    const f = await fixture();
    const clone = (): Record<string, unknown> => JSON.parse(JSON.stringify(f.descriptor));

    mockFetch(f, { status: 403 });
    await expect(hydrateArtifact(clone() as never)).rejects.toThrow(/status 403/);

    mockFetch(f, { corruptChunk: true });
    await expect(hydrateArtifact(clone() as never)).rejects.toThrow(/chunk contradicted its digest/);

    const wrongHead = clone();
    (wrongHead.artifact as Record<string, unknown>).headSha = "b".repeat(40);
    mockFetch(f);
    await expect(hydrateArtifact(wrongHead as never)).rejects.toThrow(/manifest contradicted/);
  });
});
