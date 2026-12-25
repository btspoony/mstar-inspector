import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";

// Dynamic import: the cloudflare:workers mock must register before the module
// (and the WorkerEntrypoint base it extends) is evaluated.
const { EGRESS_PASS_THROUGH_HOSTS, EgressPassThroughGateway, isAllowedPassThroughRequest } =
  await import("../../src/worker/egress-pass-through");

function makeGateway(
  props: { host: string; allowedMethods?: readonly string[]; allowedPathPrefixes?: readonly string[] },
  env: { REVIEW_INPUT_ACCOUNT_ID?: string; REVIEW_INPUT_BUCKET_NAME?: string } | undefined = {},
) {
  return new EgressPassThroughGateway({ props } as never, env as never);
}

const R2_HOST = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const R2_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const R2_BUCKET = "review-bucket";
const R2_RULE = {
  host: R2_HOST,
  allowedMethods: ["GET"] as const,
  allowedPathPrefixes: [
    `/${R2_BUCKET}/review-input/`,
    `/${R2_BUCKET}/review-input-manifests/`,
    `/${R2_BUCKET}/review-input-chunks/`,
  ],
};

function withFetchStub<T>(
  handler: (...args: Parameters<typeof fetch>) => Promise<Response>,
  run: (calls: Array<Parameters<typeof fetch>>) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const calls: Array<Parameters<typeof fetch>> = [];
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    calls.push(args);
    return handler(...args);
  }) as typeof fetch;
  return run(calls).finally(() => {
    globalThis.fetch = original;
  });
}

describe("egress pass-through host allowlist", () => {
  test("exports the two pass-through hosts", () => {
    expect([...EGRESS_PASS_THROUGH_HOSTS]).toEqual(["github.com", "api.github.com"]);
  });

  test("isAllowedPassThroughRequest accepts only https with the exact expected host", () => {
    expect(isAllowedPassThroughRequest(new Request("https://github.com/acme/widgets"), "github.com")).toBe(true);
    expect(isAllowedPassThroughRequest(new Request("https://api.github.com/repos/acme/widgets"), "api.github.com")).toBe(
      true,
    );
    expect(isAllowedPassThroughRequest(new Request("http://github.com/acme/widgets"), "github.com")).toBe(false);
    expect(isAllowedPassThroughRequest(new Request("https://api.github.com/repos/acme/widgets"), "github.com")).toBe(
      false,
    );
    expect(isAllowedPassThroughRequest(new Request("https://github.com.evil.example/acme"), "github.com")).toBe(false);
    expect(isAllowedPassThroughRequest(new Request("https://user:pass@github.com/acme"), "github.com")).toBe(false);
    expect(isAllowedPassThroughRequest(new Request("https://github.com:8443/acme"), "github.com")).toBe(false);
  });
});

describe("EgressPassThroughGateway", () => {
  test("forwards an allowed request untouched with redirect manual and no credential rewrite", async () => {
    const request = new Request("https://api.github.com/repos/acme/widgets/pulls/42", {
      method: "POST",
      headers: { authorization: "Bearer caller-token", "content-type": "application/json", "x-custom": "1" },
      body: JSON.stringify({ hello: "world" }),
    });
    const gateway = makeGateway({ host: "api.github.com" });

    const response = await withFetchStub(
      async () => new Response(null, { status: 302, headers: { location: "https://github.com/login" } }),
      async (calls) => {
        const result = await gateway.fetch(request);
        expect(calls).toHaveLength(1);
        const [forwardedInput, init] = calls[0]!;
        const forwarded = forwardedInput as Request;
        expect(forwarded).toBe(request);
        expect(init).toEqual({ redirect: "manual" });
        expect(forwarded.method).toBe("POST");
        expect(forwarded.headers.get("authorization")).toBe("Bearer caller-token");
        expect(forwarded.headers.get("x-custom")).toBe("1");
        expect([...forwarded.headers.keys()].sort()).toEqual(["authorization", "content-type", "x-custom"]);
        expect(await forwarded.clone().text()).toBe(JSON.stringify({ hello: "world" }));
        return result;
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://github.com/login");
  });

  test("does not inject an authorization header on a request that carries none", async () => {
    const request = new Request("https://github.com/acme/widgets.git/info/refs?service=git-upload-pack", {
      method: "GET",
      headers: { accept: "application/x-git-upload-pack-advertisement" },
    });
    const gateway = makeGateway({ host: "github.com" });

    await withFetchStub(
      async () => new Response("ok", { status: 200 }),
      async (calls) => {
        await gateway.fetch(request);
        const forwarded = calls[0]![0] as Request;
        expect(forwarded.headers.get("authorization")).toBeNull();
        expect([...forwarded.headers.keys()]).toEqual(["accept"]);
      },
    );
  });

  test("refuses a request to another host, another protocol, or with userinfo without fetching", async () => {
    const gateway = makeGateway({ host: "github.com" });
    const refused = [
      new Request("https://api.github.com/repos/acme/widgets"),
      new Request("http://github.com/acme/widgets"),
      new Request("https://github.com.evil.example/acme"),
      new Request("https://user:pass@github.com/acme"),
      new Request("https://github.com:8443/acme"),
    ];

    await withFetchStub(
      async () => new Response("should not be fetched"),
      async (calls) => {
        for (const request of refused) {
          const response = await gateway.fetch(request);
          expect(response.status).toBe(403);
          expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
          expect(response.headers.get("x-should-retry")).toBe("false");
          expect(await response.text()).toBe("egress pass-through refused");
        }
        expect(calls).toHaveLength(0);
      },
    );
  });

  test("scoped R2 rule allows GET for the three review-input prefixes and forwards SigV4 query params untouched", async () => {
    const gateway = makeGateway(R2_RULE, {
      REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID,
      REVIEW_INPUT_BUCKET_NAME: R2_BUCKET,
    });
    const urls = [
      `https://${R2_HOST}/${R2_BUCKET}/review-input/attempt-1/uuid-1?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef`,
      `https://${R2_HOST}/${R2_BUCKET}/review-input-manifests/app/owner/next.js/42/sha/att/uuid?X-Amz-Expires=120`,
      `https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/0123456789abcdef?X-Amz-Expires=120`,
    ];

    await withFetchStub(
      async () => new Response("chunk-bytes", { status: 200 }),
      async (calls) => {
        for (const url of urls) {
          const request = new Request(url, { method: "GET" });
          const response = await gateway.fetch(request);
          expect(response.status).toBe(200);
          expect(calls[calls.length - 1]![0]).toBe(request);
          expect(calls[calls.length - 1]![1]).toEqual({ redirect: "manual" });
        }
        expect(calls).toHaveLength(urls.length);
      },
    );
  });

  test("scoped R2 rule refuses disallowed methods, buckets, prefixes, empty keys, and traversal/encoding smuggling", async () => {
    const gateway = makeGateway(R2_RULE, {
      REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID,
      REVIEW_INPUT_BUCKET_NAME: R2_BUCKET,
    });
    const refusedRequests: Request[] = [
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, { method: "PUT" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, { method: "POST" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, { method: "DELETE" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, { method: "HEAD" }),
      new Request(`https://${R2_HOST}/other-bucket/review-input-chunks/abc`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/secrets/config`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/../secrets`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/%2e%2e/secrets`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/%2E%2E/secrets`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/a%2fb`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/a%2Fb`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/a%5cb`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input/a%5Cb`, { method: "GET" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input//abc`, { method: "GET" }),
      new Request(`http://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, { method: "GET" }),
      new Request(`https://${R2_HOST}:8443/${R2_BUCKET}/review-input-chunks/abc`, { method: "GET" }),
      new Request(`https://user:pass@${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, { method: "GET" }),
    ];

    // Also test synthetic Request-like objects with unnormalized ".." / "." / "\\" in url
    // (the standard Request constructor normalizes dot segments before gateway.fetch runs).
    const unnormalizedRequests = [
      { url: `https://${R2_HOST}/${R2_BUCKET}/review-input/a/../b`, method: "GET" } as Request,
      { url: `https://${R2_HOST}/${R2_BUCKET}/review-input/./b`, method: "GET" } as Request,
      { url: `https://${R2_HOST}/${R2_BUCKET}/review-input/a\\b`, method: "GET" } as Request,
    ];

    await withFetchStub(
      async () => new Response("should not be fetched"),
      async (calls) => {
        for (const request of [...refusedRequests, ...unnormalizedRequests]) {
          const response = await gateway.fetch(request);
          expect(response.status).toBe(403);
          expect(await response.text()).toBe("egress pass-through refused");
        }
        expect(calls).toHaveLength(0);
      },
    );
  });

  test("refuses unscoped R2 hosts and arbitrary non-allowlisted hosts", async () => {
    const r2Req = new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`);
    expect(isAllowedPassThroughRequest(r2Req, R2_HOST)).toBe(false);
    expect(isAllowedPassThroughRequest(r2Req, { host: R2_HOST })).toBe(false);
    expect(
      isAllowedPassThroughRequest(r2Req, {
        host: R2_HOST,
        allowedMethods: ["GET", "PUT"],
        allowedPathPrefixes: R2_RULE.allowedPathPrefixes,
      }),
    ).toBe(false);
    expect(
      isAllowedPassThroughRequest(r2Req, {
        host: R2_HOST,
        allowedMethods: ["GET"],
        allowedPathPrefixes: [],
      }),
    ).toBe(false);
    expect(
      isAllowedPassThroughRequest(r2Req, {
        host: R2_HOST,
        allowedMethods: ["GET"],
        allowedPathPrefixes: [`/${R2_BUCKET}/../other/`],
      }),
    ).toBe(false);
    expect(isAllowedPassThroughRequest(new Request("https://evil.example/foo"), "evil.example")).toBe(false);
  });

  test("enforces fail-closed env REVIEW_INPUT_ACCOUNT_ID and REVIEW_INPUT_BUCKET_NAME cross-checks and exact prefixes", async () => {
    const request = new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc`, {
      method: "GET",
    });
    const refusedGateways = [
      makeGateway(R2_RULE, undefined),
      makeGateway(R2_RULE, {}),
      makeGateway(R2_RULE, { REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID }),
      makeGateway(R2_RULE, { REVIEW_INPUT_BUCKET_NAME: R2_BUCKET }),
      makeGateway(R2_RULE, {
        REVIEW_INPUT_ACCOUNT_ID: "fedcba9876543210fedcba9876543210",
        REVIEW_INPUT_BUCKET_NAME: R2_BUCKET,
      }),
      makeGateway(R2_RULE, {
        REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID,
        REVIEW_INPUT_BUCKET_NAME: "different-bucket",
      }),
      makeGateway(
        {
          host: R2_HOST,
          allowedMethods: ["GET"],
          allowedPathPrefixes: [`/${R2_BUCKET}/`],
        },
        { REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID, REVIEW_INPUT_BUCKET_NAME: R2_BUCKET },
      ),
      makeGateway(
        {
          host: R2_HOST,
          allowedMethods: ["GET"],
          allowedPathPrefixes: [`/${R2_BUCKET}/secrets/`],
        },
        { REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID, REVIEW_INPUT_BUCKET_NAME: R2_BUCKET },
      ),
    ];

    await withFetchStub(
      async () => new Response("should not be fetched"),
      async (calls) => {
        for (const gateway of refusedGateways) {
          expect((await gateway.fetch(request)).status).toBe(403);
        }
        expect(calls).toHaveLength(0);
      },
    );

    expect(
      isAllowedPassThroughRequest(request, {
        host: R2_HOST,
        allowedMethods: ["GET"],
        allowedPathPrefixes: [`/${R2_BUCKET}/./review-input/`],
      }),
    ).toBe(false);
    expect(
      isAllowedPassThroughRequest(request, {
        host: R2_HOST,
        allowedMethods: ["GET"],
        allowedPathPrefixes: [`/${R2_BUCKET}/review%2einput/`],
      }),
    ).toBe(false);
    expect(isAllowedPassThroughRequest(request, null as never)).toBe(false);
  });

  test("allows normalized uppercase/padded env account id and %2F inside SigV4 query string", async () => {
    const gateway = makeGateway(R2_RULE, {
      REVIEW_INPUT_ACCOUNT_ID: `  ${R2_ACCOUNT_ID.toUpperCase()}  `,
      REVIEW_INPUT_BUCKET_NAME: R2_BUCKET,
    });
    const request = new Request(
      `https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/0123456789abcdef?X-Amz-Credential=AKIA%2F20261225%2Fauto%2Fs3%2Faws4_request&X-Amz-Expires=120`,
      { method: "GET" },
    );

    await withFetchStub(
      async () => new Response("ok", { status: 200 }),
      async (calls) => {
        const response = await gateway.fetch(request);
        expect(response.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(calls[0]![0]).toBe(request);
        expect(calls[0]![1]).toEqual({ redirect: "manual" });
      },
    );
  });
});
