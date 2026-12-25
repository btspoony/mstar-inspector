import { describe, expect, test } from "bun:test";
import "../helpers/cloudflare-workers-mock";

// Dynamic import: the cloudflare:workers mock must register before the module
// (and the WorkerEntrypoint base it extends) is evaluated.
const { EGRESS_PASS_THROUGH_HOSTS, EgressPassThroughGateway, isAllowedPassThroughRequest } =
  await import("../../src/worker/egress-pass-through");

function makeGateway(host: "github.com" | "api.github.com") {
  return new EgressPassThroughGateway({ props: { host } } as never, {} as never);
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
  });
});

describe("EgressPassThroughGateway", () => {
  test("forwards an allowed request untouched with redirect manual and no credential rewrite", async () => {
    const request = new Request("https://api.github.com/repos/acme/widgets/pulls/42", {
      method: "POST",
      headers: { authorization: "Bearer caller-token", "content-type": "application/json", "x-custom": "1" },
      body: JSON.stringify({ hello: "world" }),
    });
    const gateway = makeGateway("api.github.com");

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
    const gateway = makeGateway("github.com");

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
    const gateway = makeGateway("github.com");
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
