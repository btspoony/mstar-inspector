import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";
import { reviewInputPassThroughTarget } from "../../src/store/review-input-url";

// Dynamic import: the cloudflare:workers mock must register before the module
// (and the WorkerEntrypoint base it extends) is evaluated.
const { EGRESS_PASS_THROUGH_HOSTS, EgressPassThroughGateway, isAllowedPassThroughRequest } =
  await import("../../src/worker/egress-pass-through");

type PassThroughProps = {
  host: string;
  allowedMethods?: readonly string[];
  allowedPathPrefix?: string;
};

function makeGateway(props: PassThroughProps) {
  return new EgressPassThroughGateway({ props } as never, {} as never);
}

/** A Request carrying an un-normalized URL, as a raw HTTP client could send. */
function withRawUrl(request: Request, url: string): Request {
  Object.defineProperty(request, "url", { value: url });
  return request;
}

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
    expect(isAllowedPassThroughRequest(new Request("https://github.com/acme"), "")).toBe(false);
    expect(isAllowedPassThroughRequest(new Request("https://github.com/acme"), "GitHub.com")).toBe(false);
  });
});

const R2_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const R2_BUCKET = "mstar-inspector-review-input";
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
const R2_PROPS: PassThroughProps = {
  host: R2_HOST,
  allowedMethods: ["GET", "HEAD"],
  allowedPathPrefix: `/${R2_BUCKET}/`,
};

describe("reviewInputPassThroughTarget", () => {
  test("a valid account id and bucket yield a lowercase read-only target", () => {
    expect(
      reviewInputPassThroughTarget({
        REVIEW_INPUT_ACCOUNT_ID: "ABCDEF0123456789ABCDEF0123456789",
        REVIEW_INPUT_BUCKET_NAME: R2_BUCKET,
      }),
    ).toEqual({
      kind: "target",
      host: "abcdef0123456789abcdef0123456789.r2.cloudflarestorage.com",
      allowedMethods: ["GET", "HEAD"],
      allowedPathPrefix: `/${R2_BUCKET}/`,
    });
  });

  test("an absent or empty account id disables the intercept", () => {
    expect(reviewInputPassThroughTarget({})).toEqual({ kind: "none" });
    expect(reviewInputPassThroughTarget({ REVIEW_INPUT_ACCOUNT_ID: "" })).toEqual({ kind: "none" });
    expect(
      reviewInputPassThroughTarget({
        REVIEW_INPUT_ACCOUNT_ID: "",
        REVIEW_INPUT_BUCKET_NAME: "not a bucket",
      }),
    ).toEqual({ kind: "none" });
  });

  test("a malformed account id fails closed", () => {
    for (const accountId of ["bad.id", "bad_id", "bad id", "-leading", "trailing-", "a".repeat(64)]) {
      expect(
        reviewInputPassThroughTarget({
          REVIEW_INPUT_ACCOUNT_ID: accountId,
          REVIEW_INPUT_BUCKET_NAME: R2_BUCKET,
        }),
      ).toEqual({ kind: "invalid", reason: "account_id" });
    }
  });

  test("a missing or malformed bucket fails closed", () => {
    for (const bucket of [
      undefined,
      "",
      "ab",
      "bucket..name",
      "..bucket",
      "Bucket",
      "bucket_name",
      "bucket name",
      "a".repeat(64),
    ]) {
      expect(
        reviewInputPassThroughTarget({
          REVIEW_INPUT_ACCOUNT_ID: R2_ACCOUNT_ID,
          REVIEW_INPUT_BUCKET_NAME: bucket,
        }),
      ).toEqual({ kind: "invalid", reason: "bucket" });
    }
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
});

describe("EgressPassThroughGateway with R2 read-only limits", () => {
  test("allows GET and HEAD under the bucket prefix with redirect manual and untouched headers", async () => {
    for (const method of ["GET", "HEAD"]) {
      const request = new Request(`https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc?X-Amz-Signature=sig`, {
        method,
        headers: { authorization: "Bearer caller-token", "x-custom": "1" },
      });
      await withFetchStub(
        async () => new Response(null, { status: 200 }),
        async (calls) => {
          await makeGateway(R2_PROPS).fetch(request);
          expect(calls).toHaveLength(1);
          const [forwardedInput, init] = calls[0]!;
          const forwarded = forwardedInput as Request;
          expect(forwarded).toBe(request);
          expect(init).toEqual({ redirect: "manual" });
          expect(forwarded.method).toBe(method);
          expect(forwarded.headers.get("authorization")).toBe("Bearer caller-token");
          expect(forwarded.headers.get("x-custom")).toBe("1");
          expect([...forwarded.headers.keys()].sort()).toEqual(["authorization", "x-custom"]);
        },
      );
    }
  });

  test("allows a presigned URL whose query carries percent-encoded slashes", async () => {
    const request = new Request(
      `https://${R2_HOST}/${R2_BUCKET}/review-input-chunks/abc?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261225%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261225T000000Z&X-Amz-Expires=120&X-Amz-SignedHeaders=host&X-Amz-Signature=sig`,
      { method: "GET" },
    );
    await withFetchStub(
      async () => new Response(null, { status: 200 }),
      async (calls) => {
        const response = await makeGateway(R2_PROPS).fetch(request);
        expect(response.status).toBe(200);
        expect(calls).toHaveLength(1);
        const [forwardedInput, init] = calls[0]!;
        expect(forwardedInput).toBe(request);
        expect(init).toEqual({ redirect: "manual" });
        expect((forwardedInput as Request).url).toBe(request.url);
      },
    );
  });

  test("does not inject an authorization header on an R2 request that carries none", async () => {
    const request = new Request(`https://${R2_HOST}/${R2_BUCKET}/key?X-Amz-Signature=sig`, {
      method: "GET",
      headers: { "x-amz-date": "20261225T000000Z" },
    });
    await withFetchStub(
      async () => new Response("ok", { status: 200 }),
      async (calls) => {
        await makeGateway(R2_PROPS).fetch(request);
        const forwarded = calls[0]![0] as Request;
        expect(forwarded.headers.get("authorization")).toBeNull();
        expect([...forwarded.headers.keys()]).toEqual(["x-amz-date"]);
        expect(forwarded.url).toBe(request.url);
      },
    );
  });

  test("refuses disallowed methods, buckets, traversal, and host shapes without fetching", async () => {
    const refused: Request[] = [
      new Request(`https://${R2_HOST}/${R2_BUCKET}/key`, { method: "POST" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/key`, { method: "PUT" }),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/key`, { method: "DELETE" }),
      new Request(`https://${R2_HOST}/other-bucket/key`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/a%2fb`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/a%2Fb`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/a%5cb`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/a%5Cb`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/a%2eb`),
      new Request(`https://${R2_HOST}/${R2_BUCKET}/a%2Eb`),
      withRawUrl(new Request(`https://${R2_HOST}/${R2_BUCKET}/key`), `https://${R2_HOST}/${R2_BUCKET}/../other/key`),
      withRawUrl(new Request(`https://${R2_HOST}/${R2_BUCKET}/key`), `https://${R2_HOST}/${R2_BUCKET}/./key`),
      new Request(`https://other.r2.cloudflarestorage.com/${R2_BUCKET}/key`),
      new Request(`http://${R2_HOST}/${R2_BUCKET}/key`),
      new Request(`https://${R2_HOST}:8443/${R2_BUCKET}/key`),
      new Request(`https://user:pass@${R2_HOST}/${R2_BUCKET}/key`),
    ];

    await withFetchStub(
      async () => new Response("should not be fetched"),
      async (calls) => {
        for (const request of refused) {
          const response = await makeGateway(R2_PROPS).fetch(request);
          expect(response.status).toBe(403);
          expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
          expect(response.headers.get("x-should-retry")).toBe("false");
          expect(await response.text()).toBe("egress pass-through refused");
        }
        expect(calls).toHaveLength(0);
      },
    );
  });

  test("refuses a malformed path prefix option and a method outside the configured list", () => {
    const url = `https://${R2_HOST}/${R2_BUCKET}/key`;
    expect(isAllowedPassThroughRequest(new Request(url), R2_HOST, { allowedPathPrefix: `/${R2_BUCKET}` })).toBe(
      false,
    );
    expect(isAllowedPassThroughRequest(new Request(url), R2_HOST, { allowedPathPrefix: `${R2_BUCKET}/` })).toBe(
      false,
    );
    expect(
      isAllowedPassThroughRequest(new Request(url, { method: "PATCH" }), R2_HOST, {
        allowedMethods: ["GET", "HEAD"],
        allowedPathPrefix: `/${R2_BUCKET}/`,
      }),
    ).toBe(false);
    expect(
      isAllowedPassThroughRequest(new Request(url, { method: "get" }), R2_HOST, {
        allowedMethods: ["GET"],
        allowedPathPrefix: `/${R2_BUCKET}/`,
      }),
    ).toBe(true);
  });
});
