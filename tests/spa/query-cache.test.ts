import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import {
  CACHE_MAX_ENTRIES,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_STALE_WHILE_REVALIDATE_MS,
  PREFETCH_INTENT_MS,
  PREFETCH_MAX_IN_FLIGHT,
  PREFETCH_MAX_PER_WINDOW,
  cachedApiJson,
  cancelPrefetchApiJson,
  clearQueryCache,
  invalidateApiPrefix,
  normalizeCacheKey,
  prefetchApiJson,
  retainedPayloadCount,
} from "../../src/spa/query-cache";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;
let dom: ReturnType<typeof installDom>;
let requests: string[];

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  dom = installDom("https://inspector.example/dashboard/acme/apps");
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    return respond({ url });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  dom.cleanup();
});

describe("normalizeCacheKey", () => {
  test("sorts query parameters and drops the fragment", () => {
    expect(normalizeCacheKey("/dashboard/acme/api/apps?b=2&a=1#top")).toBe(
      "/dashboard/acme/api/apps?a=1&b=2",
    );
    expect(normalizeCacheKey("/dashboard/acme/api/apps")).toBe("/dashboard/acme/api/apps");
  });

  test("a differently ordered address hits the same entry", async () => {
    const first = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps?b=2&a=1");
    await first.promise;
    const second = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps?a=1&b=2");
    expect(second.snapshot).toEqual({ url: "/dashboard/acme/api/apps?b=2&a=1" });
    expect(requests).toHaveLength(1);
  });
});

describe("cachedApiJson", () => {
  test("a warm snapshot renders without starting its promise", async () => {
    const first = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps");
    await first.promise;
    const warm = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps");
    expect(warm.snapshot).toEqual({ url: "/dashboard/acme/api/apps" });
    expect(requests).toHaveLength(1);
    await warm.promise;
    expect(requests).toHaveLength(1);
  });

  test("concurrent identical GETs share one request", async () => {
    const deferred = Promise.withResolvers<Response>();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return deferred.promise;
    }) as unknown as typeof fetch;

    const a = cachedApiJson<{ ok: boolean }>("/dashboard/acme/api/targets");
    const b = cachedApiJson<{ ok: boolean }>("/dashboard/acme/api/targets");
    const both = Promise.all([a.promise, b.promise]);
    deferred.resolve(respond({ ok: true }));
    expect(await both).toEqual([{ ok: true }, { ok: true }]);
    expect(requests).toHaveLength(1);
  });

  test("a stale snapshot revalidates in the background", async () => {
    await cachedApiJson<{ url: string }>("/dashboard/acme/api/apps").promise;
    const stale = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps", { maxAgeMs: 0 });
    expect(stale.snapshot).toEqual({ url: "/dashboard/acme/api/apps" });
    expect(requests).toHaveLength(1);
    await stale.promise;
    expect(requests).toHaveLength(2);
  });

  test("force bypasses a fresh entry but still serves its snapshot", async () => {
    await cachedApiJson<{ url: string }>("/dashboard/acme/api/apps").promise;
    const forced = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps", { force: true });
    expect(forced.snapshot).toEqual({ url: "/dashboard/acme/api/apps" });
    await forced.promise;
    expect(requests).toHaveLength(2);
  });

  test("a failed revalidation keeps the stale snapshot", async () => {
    await cachedApiJson<{ url: string }>("/dashboard/acme/api/apps").promise;
    globalThis.fetch = (async () => respond({ error: "boom" }, 500)) as unknown as typeof fetch;
    await expect(
      cachedApiJson("/dashboard/acme/api/apps", { maxAgeMs: 0 }).promise,
    ).rejects.toMatchObject({ status: 500 });
    expect(cachedApiJson<{ url: string }>("/dashboard/acme/api/apps").snapshot).toEqual({
      url: "/dashboard/acme/api/apps",
    });
  });

  test("a new window starts with an empty cache", async () => {
    await cachedApiJson<{ url: string }>("/dashboard/acme/api/apps").promise;
    dom.cleanup();
    dom = installDom("https://inspector.example/dashboard/acme/apps");
    const fresh = cachedApiJson<{ url: string }>("/dashboard/acme/api/apps");
    expect(fresh.snapshot).toBeNull();
    await fresh.promise;
    expect(requests).toHaveLength(2);
  });

  test("retention keeps at most CACHE_MAX_ENTRIES payloads", async () => {
    for (let index = 0; index <= CACHE_MAX_ENTRIES; index += 1) {
      await cachedApiJson(`/dashboard/acme/api/apps/${index}`).promise;
    }
    expect(cachedApiJson("/dashboard/acme/api/apps/0").snapshot).toBeNull();
    expect(
      cachedApiJson(`/dashboard/acme/api/apps/${CACHE_MAX_ENTRIES}`).snapshot,
    ).not.toBeNull();
  });

  test("sequential settlement never publishes past the ceiling", async () => {
    for (let index = 0; index <= CACHE_MAX_ENTRIES; index += 1) {
      await cachedApiJson(`/dashboard/acme/api/apps/${index}`).promise;
    }
    // Observed directly: no read may prune before this assertion.
    expect(retainedPayloadCount()).toBe(CACHE_MAX_ENTRIES);
  });

  test("a concurrent burst settles to the ceiling without dropping pending dedupe targets", async () => {
    const gates = Array.from(
      { length: CACHE_MAX_ENTRIES + 6 },
      () => Promise.withResolvers<Response>(),
    );
    let calls = 0;
    globalThis.fetch = (async () => gates[calls++]!.promise) as unknown as typeof fetch;
    const reads = gates.map((_, index) =>
      cachedApiJson(`/dashboard/acme/api/apps/burst-${index}`).promise,
    );
    // In-flight entries are the dedupe targets, so they are retained.
    expect(retainedPayloadCount()).toBe(gates.length);
    gates.forEach((gate, index) => gate.resolve(respond({ index })));
    await Promise.all(reads);
    expect(retainedPayloadCount()).toBe(CACHE_MAX_ENTRIES);
  });

  test("an expired payload is reclaimed instead of served as an arbitrarily stale read", async () => {
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      await cachedApiJson("/dashboard/acme/api/apps/stale").promise;
      clock.mockReturnValue(now + DEFAULT_MAX_AGE_MS + DEFAULT_STALE_WHILE_REVALIDATE_MS + 1);
      const late = cachedApiJson("/dashboard/acme/api/apps/stale", {
        staleWhileRevalidateMs: 10 * 60_000,
      });
      expect(late.snapshot).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  test("retention never drops an in-flight read another caller joins", async () => {
    const held = Promise.withResolvers<Response>();
    globalThis.fetch = (async () => held.promise) as unknown as typeof fetch;
    const read = cachedApiJson<{ value: string }>("/dashboard/acme/api/apps/held");
    const pending = read.promise;
    globalThis.fetch = (async (input: RequestInfo | URL) => respond({ url: String(input) })) as typeof fetch;
    for (let index = 0; index < CACHE_MAX_ENTRIES + 2; index += 1) {
      await cachedApiJson(`/dashboard/acme/api/apps/${index}`).promise;
    }
    expect(cachedApiJson("/dashboard/acme/api/apps/held").promise).toBe(pending);
    held.resolve(respond({ value: "held" }));
    await expect(pending).resolves.toEqual({ value: "held" });
    expect(cachedApiJson<{ value: string }>("/dashboard/acme/api/apps/held").snapshot).toEqual({
      value: "held",
    });
  });
});

describe("invalidation", () => {
  test("a prefix drops only the reads it owns", async () => {
    await cachedApiJson("/dashboard/acme/api/apps").promise;
    await cachedApiJson("/dashboard/acme/api/apps/7").promise;
    await cachedApiJson("/dashboard/acme/api/review-bots").promise;

    invalidateApiPrefix("/api/apps");

    expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();
    expect(cachedApiJson("/dashboard/acme/api/apps/7").snapshot).toBeNull();
    expect(cachedApiJson("/dashboard/acme/api/review-bots").snapshot).toEqual({
      url: "/dashboard/acme/api/review-bots",
    });
  });

  test("clearQueryCache drops every read", async () => {
    await cachedApiJson("/dashboard/acme/api/apps").promise;
    await cachedApiJson("/dashboard/acme/api/targets").promise;
    clearQueryCache();
    expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();
    expect(cachedApiJson("/dashboard/acme/api/targets").snapshot).toBeNull();
  });

  test("an invalidated request's rejection never deletes its replacement", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    }) as unknown as typeof fetch;

    const oldRead = cachedApiJson<{ value: string }>("/dashboard/acme/api/apps");
    const oldPromise = oldRead.promise;
    invalidateApiPrefix("/api/apps");
    const replacement = cachedApiJson<{ value: string }>("/dashboard/acme/api/apps");
    const replacementPromise = replacement.promise;

    first.reject(new Error("old boom"));
    await expect(oldPromise).rejects.toThrow("old boom");

    // The replacement is still the installed pending entry.
    expect(cachedApiJson("/dashboard/acme/api/apps").promise).toBe(replacementPromise);

    second.resolve(respond({ value: "new" }));
    await expect(replacementPromise).resolves.toEqual({ value: "new" });
    expect(cachedApiJson<{ value: string }>("/dashboard/acme/api/apps").snapshot).toEqual({
      value: "new",
    });
  });

  test("an invalidated request's success never replaces the newer answer", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    }) as unknown as typeof fetch;

    const stale = cachedApiJson<{ value: string }>("/dashboard/acme/api/apps");
    const stalePromise = stale.promise;
    invalidateApiPrefix("/api/apps");
    const replacement = cachedApiJson<{ value: string }>("/dashboard/acme/api/apps");
    const replacementPromise = replacement.promise;

    second.resolve(respond({ value: "new" }));
    await expect(replacementPromise).resolves.toEqual({ value: "new" });

    first.resolve(respond({ value: "old" }));
    await expect(stalePromise).resolves.toEqual({ value: "old" });
    expect(cachedApiJson<{ value: string }>("/dashboard/acme/api/apps").snapshot).toEqual({
      value: "new",
    });
  });

  test("prefetch waits for intent and bounds a row burst", async () => {
    jest.useFakeTimers();
    try {
      for (const id of ["1", "2", "3", "4", "5"]) {
        prefetchApiJson(`/dashboard/acme/api/targets/${id}`);
      }
      expect(requests).toHaveLength(0);
      jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      expect(requests).toHaveLength(PREFETCH_MAX_PER_WINDOW);
    } finally {
      jest.useRealTimers();
    }
  });

  test("prefetch warms one read and a second hover is free", async () => {
    jest.useFakeTimers();
    try {
      prefetchApiJson("/dashboard/acme/api/targets");
      jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      expect(requests).toHaveLength(1);
      await cachedApiJson("/dashboard/acme/api/targets").promise;
      expect(requests).toHaveLength(1);
      expect(cachedApiJson<{ url: string }>("/dashboard/acme/api/targets").snapshot).toEqual({
        url: "/dashboard/acme/api/targets",
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test("cancelled intent never starts a read", async () => {
    jest.useFakeTimers();
    try {
      prefetchApiJson("/dashboard/acme/api/targets/1");
      cancelPrefetchApiJson("/dashboard/acme/api/targets/1");
      jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      expect(requests).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("slow speculative reads hold fixed slots and never starve a foreground read", async () => {
    jest.useFakeTimers();
    const gates = [
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
    ];
    let calls = 0;
    globalThis.fetch = (async () => gates[calls++]!.promise) as unknown as typeof fetch;
    try {
      prefetchApiJson("/dashboard/acme/api/targets/1");
      prefetchApiJson("/dashboard/acme/api/targets/2");
      jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      expect(calls).toBe(PREFETCH_MAX_IN_FLIGHT);

      // A later rate window admits no extra speculation while the slots are held.
      jest.setSystemTime(Date.now() + 2_000);
      prefetchApiJson("/dashboard/acme/api/targets/3");
      jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      expect(calls).toBe(PREFETCH_MAX_IN_FLIGHT);

      // The foreground read takes its own request immediately.
      const foreground = cachedApiJson<unknown>("/dashboard/acme/api/targets/foreground").promise;
      expect(calls).toBe(PREFETCH_MAX_IN_FLIGHT + 1);
      gates[2]!.resolve(respond({ value: "foreground" }));
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      await expect(foreground).resolves.toEqual({ value: "foreground" });

      gates[0]!.resolve(respond({ value: "one" }));
      gates[1]!.resolve(respond({ value: "two" }));
      for (let flush = 0; flush < 10; flush += 1) await Promise.resolve();

      // Settling the slow reads frees the slots, and the same open rate window
      // now admits the next speculative read.
      prefetchApiJson("/dashboard/acme/api/targets/4");
      jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
      expect(calls).toBe(PREFETCH_MAX_IN_FLIGHT + 2);
      gates[3]!.resolve(respond({ value: "four" }));
      for (let flush = 0; flush < 4; flush += 1) await Promise.resolve();
    } finally {
      jest.useRealTimers();
    }
  });
});
