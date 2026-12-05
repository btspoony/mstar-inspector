import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cachedApiJson,
  clearQueryCache,
  invalidateApiPrefix,
  normalizeCacheKey,
  prefetchApiJson,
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

  test("prefetch warms one read and a second hover is free", async () => {
    prefetchApiJson("/dashboard/acme/api/targets");
    await cachedApiJson("/dashboard/acme/api/targets").promise;
    expect(requests).toHaveLength(1);
    prefetchApiJson("/dashboard/acme/api/targets");
    await cachedApiJson("/dashboard/acme/api/targets").promise;
    expect(requests).toHaveLength(1);
    expect(cachedApiJson("/dashboard/acme/api/targets").snapshot).toEqual({
      url: "/dashboard/acme/api/targets",
    });
  });
});
