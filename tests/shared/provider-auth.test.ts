import { describe, expect, test } from "bun:test";
import {
  CAPABILITY_ENDPOINT_PATHS,
  googleModelFromPath as capabilityGoogleModelFromPath,
} from "../../packages/shared/src/capability-token";
import {
  LLM_PROXY_HOST,
  buildUpstreamHeaders,
  buildUpstreamInit,
  composeUpstreamUrl,
  endpointMatches,
  expectedEndpointPath,
  extractCapabilityToken,
  fallbackProviderAlias,
  googleModelFromPath,
  proxyBaseUrl,
  upstreamAuthFor,
} from "../../packages/shared/src/provider-auth";

const TOKEN_A = "mstcap_synthetic_token_alpha";
const TOKEN_B = "mstcap_synthetic_token_bravo";
const REAL_KEY = "synthetic-real-upstream-key";

describe("proxy host helpers", () => {
  test("LLM_PROXY_HOST and proxyBaseUrl build the provider-scoped proxy URL", () => {
    expect(LLM_PROXY_HOST).toBe("llm-proxy.internal");
    expect(proxyBaseUrl("opencode-zen")).toBe("https://llm-proxy.internal/opencode-zen");
    expect(proxyBaseUrl("my provider")).toBe("https://llm-proxy.internal/my%20provider");
  });
});

describe("fallbackProviderAlias", () => {
  test("prefixes the bot index and keeps safe provider characters", () => {
    expect(fallbackProviderAlias(0, "opencode-zen")).toBe("b0-opencode-zen");
    expect(fallbackProviderAlias(3, "my_provider-2")).toBe("b3-my_provider-2");
  });

  test("replaces invalid characters with underscores", () => {
    expect(fallbackProviderAlias(2, "my provider/v1")).toBe("b2-my_provider_v1");
    expect(fallbackProviderAlias(1, "a.b:c")).toBe("b1-a_b_c");
  });

  test("truncates the sanitized provider segment to 40 characters", () => {
    const alias = fallbackProviderAlias(1, "x".repeat(50));
    expect(alias).toBe(`b1-${"x".repeat(40)}`);
    expect(alias.length).toBe(43);
  });

  test("an empty provider id falls back to the literal `provider`", () => {
    expect(fallbackProviderAlias(0, "")).toBe("b0-provider");
    expect(fallbackProviderAlias(4, "")).toBe("b4-provider");
  });
});

describe("upstreamAuthFor (provider/lane auth matrix)", () => {
  const cases: Array<{
    name: string;
    provider: { runtimeId: string; api: string; baseUrl: string; custom: boolean };
    header: string;
    prefix: string;
  }> = [
    {
      name: "opencode-zen anthropic-messages → x-api-key",
      provider: {
        runtimeId: "opencode-zen",
        api: "anthropic-messages",
        baseUrl: "https://opencode.ai/inference",
        custom: false,
      },
      header: "x-api-key",
      prefix: "",
    },
    {
      name: "opencode-zen openai-completions → Bearer",
      provider: {
        runtimeId: "opencode-zen",
        api: "openai-completions",
        baseUrl: "https://opencode.ai/inference/v1",
        custom: false,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
    {
      name: "opencode-zen openai-responses → Bearer",
      provider: {
        runtimeId: "opencode-zen",
        api: "openai-responses",
        baseUrl: "https://opencode.ai/inference/v1",
        custom: false,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
    {
      name: "opencode-zen typesafe → Bearer",
      provider: {
        runtimeId: "opencode-zen",
        api: "typesafe",
        baseUrl: "https://opencode.ai/inference/systemone",
        custom: false,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
    {
      name: "legacy anthropic → x-api-key",
      provider: {
        runtimeId: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        custom: false,
      },
      header: "x-api-key",
      prefix: "",
    },
    {
      name: "custom anthropic-messages official host → x-api-key",
      provider: {
        runtimeId: "my-anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com/v1",
        custom: true,
      },
      header: "x-api-key",
      prefix: "",
    },
    {
      name: "custom anthropic-messages non-official host → Bearer",
      provider: {
        runtimeId: "my-anthropic",
        api: "anthropic-messages",
        baseUrl: "https://anthropic.example.com",
        custom: true,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
    {
      name: "google → x-goog-api-key",
      provider: {
        runtimeId: "google",
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        custom: false,
      },
      header: "x-goog-api-key",
      prefix: "",
    },
    {
      name: "gemini → x-goog-api-key",
      provider: {
        runtimeId: "gemini",
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        custom: false,
      },
      header: "x-goog-api-key",
      prefix: "",
    },
    {
      name: "azure → api-key",
      provider: {
        runtimeId: "azure",
        api: "azure-openai-responses",
        baseUrl: "https://my-resource.openai.azure.com",
        custom: false,
      },
      header: "api-key",
      prefix: "",
    },
    {
      name: "azure-openai → api-key",
      provider: {
        runtimeId: "azure-openai",
        api: "azure-openai-responses",
        baseUrl: "https://my-resource.openai.azure.com",
        custom: false,
      },
      header: "api-key",
      prefix: "",
    },
    {
      name: "cloudflare-ai-gateway → cf-aig-authorization Bearer",
      provider: {
        runtimeId: "cloudflare-ai-gateway",
        api: "anthropic-messages",
        baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic",
        custom: false,
      },
      header: "cf-aig-authorization",
      prefix: "Bearer ",
    },
    {
      name: "umans → x-api-key",
      provider: {
        runtimeId: "umans",
        api: "anthropic-messages",
        baseUrl: "https://api.code.umans.ai",
        custom: false,
      },
      header: "x-api-key",
      prefix: "",
    },
    {
      name: "legacy openai → Bearer",
      provider: {
        runtimeId: "openai",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        custom: false,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
    {
      name: "custom openai-completions → Bearer",
      provider: {
        runtimeId: "my-provider",
        api: "openai-completions",
        baseUrl: "https://my-provider.example.com/v1",
        custom: true,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
    {
      name: "custom typesafe → Bearer",
      provider: {
        runtimeId: "my-typesafe",
        api: "typesafe",
        baseUrl: "https://typesafe.example.com",
        custom: true,
      },
      header: "Authorization",
      prefix: "Bearer ",
    },
  ];

  test.each(cases)("$name", ({ provider, header, prefix }) => {
    expect(upstreamAuthFor(provider)).toEqual({ header, prefix });
  });
});

describe("extractCapabilityToken", () => {
  test("reads Authorization: Bearer", () => {
    const headers = new Headers({ authorization: `Bearer ${TOKEN_A}` });
    expect(extractCapabilityToken({ headers, url: "https://llm-proxy.internal/p/v1/messages" })).toBe(TOKEN_A);
  });

  test("reads x-api-key, x-goog-api-key, and api-key headers (case-insensitive)", () => {
    expect(
      extractCapabilityToken({
        headers: new Headers({ "x-api-key": TOKEN_A }),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBe(TOKEN_A);
    expect(
      extractCapabilityToken({
        headers: new Headers({ "x-goog-api-key": TOKEN_A }),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBe(TOKEN_A);
    expect(
      extractCapabilityToken({
        headers: new Headers({ "api-key": TOKEN_A }),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBe(TOKEN_A);
    expect(
      extractCapabilityToken({
        headers: { "X-Api-Key": TOKEN_A },
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBe(TOKEN_A);
  });

  test("reads query key, api_key, and api-key", () => {
    for (const name of ["key", "api_key", "api-key"]) {
      expect(
        extractCapabilityToken({
          headers: new Headers(),
          url: `https://llm-proxy.internal/p/v1/messages?${name}=${TOKEN_A}`,
        }),
      ).toBe(TOKEN_A);
    }
  });

  test("the same token in multiple positions resolves to that token", () => {
    expect(
      extractCapabilityToken({
        headers: new Headers({ authorization: `Bearer ${TOKEN_A}`, "x-api-key": TOKEN_A }),
        url: `https://llm-proxy.internal/p/v1/messages?key=${TOKEN_A}`,
      }),
    ).toBe(TOKEN_A);
  });

  test("conflicting token values return null", () => {
    expect(
      extractCapabilityToken({
        headers: new Headers({ authorization: `Bearer ${TOKEN_A}`, "x-api-key": TOKEN_B }),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBeNull();
    expect(
      extractCapabilityToken({
        headers: new Headers({ "x-api-key": TOKEN_A }),
        url: `https://llm-proxy.internal/p/v1/messages?api_key=${TOKEN_B}`,
      }),
    ).toBeNull();
  });

  test("non-Bearer Authorization is ignored; another position still resolves", () => {
    expect(
      extractCapabilityToken({
        headers: new Headers({ authorization: "Basic dXNlcjpwYXNz" }),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBeNull();
    expect(
      extractCapabilityToken({
        headers: new Headers({ authorization: "Basic dXNlcjpwYXNz", "x-api-key": TOKEN_A }),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBe(TOKEN_A);
  });

  test("missing or empty values return null", () => {
    expect(
      extractCapabilityToken({
        headers: new Headers(),
        url: "https://llm-proxy.internal/p/v1/messages",
      }),
    ).toBeNull();
    expect(
      extractCapabilityToken({
        headers: new Headers({ "x-api-key": "   " }),
        url: "https://llm-proxy.internal/p/v1/messages?key=",
      }),
    ).toBeNull();
  });
});

describe("googleModelFromPath re-export", () => {
  test("is re-exported from capability-token and keeps its behavior", () => {
    expect(googleModelFromPath).toBe(capabilityGoogleModelFromPath);
    expect(googleModelFromPath("/models/gemini-2.5-flash:streamGenerateContent")).toBe(
      "gemini-2.5-flash",
    );
    expect(googleModelFromPath("/v1/messages")).toBeNull();
  });
});

describe("expectedEndpointPath (endpoint matrix)", () => {
  const cases: Array<{ api: string; path: string }> = [
    { api: "anthropic-messages", path: "/v1/messages" },
    { api: "openai-completions", path: "/chat/completions" },
    { api: "openai-responses", path: "/responses" },
    { api: "openrouter", path: "/responses" },
    { api: "typesafe", path: "/v1/systemone" },
  ];

  test.each(cases)("$api → $path", ({ api, path }) => {
    expect(expectedEndpointPath({ runtimeId: "any-provider", api, custom: false })).toBe(path);
    expect(CAPABILITY_ENDPOINT_PATHS).toContain(path);
  });

  test("opencode-zen uses the same request suffix per api in proxy mode", () => {
    // Source-verified: proxy-mode models.yml overrides the provider baseUrl to
    // the proxy root, so the catalog's /v1 and /systemone path segments are
    // not part of the container's request suffix.
    expect(
      expectedEndpointPath({ runtimeId: "opencode-zen", api: "anthropic-messages", custom: false }),
    ).toBe("/v1/messages");
    expect(
      expectedEndpointPath({ runtimeId: "opencode-zen", api: "openai-completions", custom: false }),
    ).toBe("/chat/completions");
    expect(
      expectedEndpointPath({ runtimeId: "opencode-zen", api: "openai-responses", custom: false }),
    ).toBe("/responses");
    expect(expectedEndpointPath({ runtimeId: "opencode-zen", api: "typesafe", custom: false })).toBe(
      "/v1/systemone",
    );
  });

  test("google-generative-ai has no fixed path and throws from expectedEndpointPath", () => {
    expect(() =>
      expectedEndpointPath({ runtimeId: "google", api: "google-generative-ai", custom: false }),
    ).toThrow(/endpointMatches/);
  });
});

describe("endpointMatches", () => {
  test("fixed-path lanes match only their expected endpoint", () => {
    const anthropic = { runtimeId: "anthropic", api: "anthropic-messages", custom: false };
    expect(endpointMatches(anthropic, "/v1/messages")).toBe(true);
    expect(endpointMatches(anthropic, "/chat/completions")).toBe(false);

    const openrouter = { runtimeId: "openrouter", api: "openrouter", custom: false };
    expect(endpointMatches(openrouter, "/responses")).toBe(true);
    expect(endpointMatches(openrouter, "/chat/completions")).toBe(false);
  });

  test("google-generative-ai matches the model-scoped generate-content shape", () => {
    const google = { runtimeId: "google", api: "google-generative-ai", custom: false };
    expect(endpointMatches(google, "/models/gemini-2.5-flash:streamGenerateContent")).toBe(true);
    expect(
      endpointMatches(google, "/models/gemini-2.5-flash-preview-05-20:streamGenerateContent"),
    ).toBe(true);
    for (const bad of [
      "/models/:streamGenerateContent",
      "/models/gemini-2.5-flash",
      "/models/gemini-2.5-flash:streamGenerateContent/extra",
      "/models/a/b:streamGenerateContent",
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
      "/chat/completions",
    ]) {
      expect(endpointMatches(google, bad)).toBe(false);
    }
    expect(googleModelFromPath("/models/gemini-2.5-flash:streamGenerateContent")).toBe(
      "gemini-2.5-flash",
    );
    expect(googleModelFromPath("/models/gemini-2.5-flash")).toBeNull();
  });
});

describe("composeUpstreamUrl", () => {
  test("anthropic baseUrl with trailing /v1 or / composes /v1/messages", () => {
    for (const baseUrl of ["https://api.anthropic.com", "https://api.anthropic.com/", "https://api.anthropic.com/v1", "https://api.anthropic.com/v1/"]) {
      const result = composeUpstreamUrl(
        { runtimeId: "anthropic", api: "anthropic-messages", baseUrl, custom: false },
        "/v1/messages",
        "",
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.url.toString()).toBe("https://api.anthropic.com/v1/messages");
    }
  });

  test("anthropic baseUrl with a path prefix keeps the prefix", () => {
    const result = composeUpstreamUrl(
      {
        runtimeId: "ark",
        api: "anthropic-messages",
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan",
        custom: true,
      },
      "/v1/messages",
      "",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url.toString()).toBe("https://ark.cn-beijing.volces.com/api/plan/v1/messages");
    }
  });

  test("openai-completions keeps /v1 in a baseUrl and strips trailing slashes", () => {
    for (const baseUrl of ["https://my-provider.example.com/v1", "https://my-provider.example.com/v1/"]) {
      const result = composeUpstreamUrl(
        { runtimeId: "my-provider", api: "openai-completions", baseUrl, custom: true },
        "/chat/completions",
        "",
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.url.toString()).toBe("https://my-provider.example.com/v1/chat/completions");
      }
    }
  });

  test("openai-responses and typesafe compose their expected paths", () => {
    const responses = composeUpstreamUrl(
      { runtimeId: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1", custom: false },
      "/responses",
      "",
    );
    expect(responses.ok).toBe(true);
    if (responses.ok) expect(responses.url.toString()).toBe("https://api.openai.com/v1/responses");

    const systemOne = composeUpstreamUrl(
      { runtimeId: "typesafe", api: "typesafe", baseUrl: "https://api.typesafe.ai", custom: false },
      "/v1/systemone",
      "",
    );
    expect(systemOne.ok).toBe(true);
    if (systemOne.ok) expect(systemOne.url.toString()).toBe("https://api.typesafe.ai/v1/systemone");
  });

  test("google-generative-ai composes the model-scoped path, keeps alt=sse, and strips capability params", () => {
    const result = composeUpstreamUrl(
      {
        runtimeId: "google",
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        custom: false,
      },
      "/models/gemini-2.5-flash:streamGenerateContent",
      `?alt=sse&key=${TOKEN_A}`,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url.toString()).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      );
    }
  });

  test("google-generative-ai rejects non-generate-content paths", () => {
    const google = {
      runtimeId: "google",
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      custom: false,
    };
    for (const pathname of [
      "/models/gemini-2.5-flash",
      "/models/gemini-2.5-flash:generateContent",
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
      "/chat/completions",
    ]) {
      expect(composeUpstreamUrl(google, pathname, "?alt=sse")).toEqual({
        ok: false,
        reason: "endpoint",
      });
    }
  });

  test("openrouter composes /responses on its api/v1 base", () => {
    const result = composeUpstreamUrl(
      {
        runtimeId: "openrouter",
        api: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        custom: false,
      },
      "/responses",
      "",
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url.toString()).toBe("https://openrouter.ai/api/v1/responses");
  });

  test("opencode-zen catalog protocol baseUrls compose the real upstream paths", () => {
    const completions = composeUpstreamUrl(
      {
        runtimeId: "opencode-zen",
        api: "openai-completions",
        baseUrl: "https://opencode.ai/inference/v1",
        custom: false,
      },
      "/chat/completions",
      "",
    );
    expect(completions.ok).toBe(true);
    if (completions.ok) {
      expect(completions.url.toString()).toBe("https://opencode.ai/inference/v1/chat/completions");
    }

    const systemOne = composeUpstreamUrl(
      {
        runtimeId: "opencode-zen",
        api: "typesafe",
        baseUrl: "https://opencode.ai/inference/systemone",
        custom: false,
      },
      "/v1/systemone",
      "",
    );
    expect(systemOne.ok).toBe(true);
    if (systemOne.ok) {
      expect(systemOne.url.toString()).toBe("https://opencode.ai/inference/systemone/v1/systemone");
    }
  });

  test("preserves a baseUrl query and filters capability params from the incoming query", () => {
    const result = composeUpstreamUrl(
      {
        runtimeId: "my-provider",
        api: "openai-completions",
        baseUrl: "https://my-provider.example.com/v1?tenant=abc",
        custom: true,
      },
      "/chat/completions",
      `?beta=true&key=${TOKEN_A}&api_key=${TOKEN_B}&api-key=${TOKEN_A}&keep=1`,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url.origin).toBe("https://my-provider.example.com");
      expect(result.url.pathname).toBe("/v1/chat/completions");
      expect(result.url.searchParams.get("tenant")).toBe("abc");
      expect(result.url.searchParams.get("beta")).toBe("true");
      expect(result.url.searchParams.get("keep")).toBe("1");
      for (const name of ["key", "api_key", "api-key"]) {
        expect(result.url.searchParams.has(name)).toBe(false);
      }
      expect(result.url.toString()).not.toContain(TOKEN_A);
      expect(result.url.toString()).not.toContain(TOKEN_B);
    }
  });

  test("rejects any pathname other than the expected endpoint, including absolute URLs and traversal", () => {
    const provider = {
      runtimeId: "my-provider",
      api: "openai-completions",
      baseUrl: "https://my-provider.example.com/v1",
      custom: true,
    };
    const badPaths = [
      "/v1/messages",
      "/v1/chat/completions",
      "/chat/completions/extra",
      "/chat/completions/../messages",
      "https://evil.example.com/chat/completions",
      "//evil.example.com/chat/completions",
      "",
    ];
    for (const pathname of badPaths) {
      expect(composeUpstreamUrl(provider, pathname, "")).toEqual({ ok: false, reason: "endpoint" });
    }
  });

  test("rejects private, metadata, credentialed, and non-https baseUrls", () => {
    const badBaseUrls = [
      "http://api.example.com/v1",
      "https://localhost/v1",
      "https://127.0.0.1/v1",
      "https://10.0.0.1/v1",
      "https://172.16.0.1/v1",
      "https://192.168.1.1/v1",
      "https://169.254.169.254/v1",
      "https://metadata.google.internal/v1",
      "https://[::1]/v1",
      "https://[fc00::1]/v1",
      "https://user:pass@api.example.com/v1",
      "https://foo.internal/v1",
    ];
    for (const baseUrl of badBaseUrls) {
      const result = composeUpstreamUrl(
        { runtimeId: "my-provider", api: "openai-completions", baseUrl, custom: true },
        "/chat/completions",
        "",
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
    }
  });
});

describe("buildUpstreamHeaders", () => {
  const incoming = (): Headers =>
    new Headers({
      authorization: `Bearer ${TOKEN_A}`,
      "x-api-key": TOKEN_A,
      "x-goog-api-key": TOKEN_A,
      "api-key": TOKEN_A,
      "cf-aig-authorization": `Bearer ${TOKEN_A}`,
      "cf-connecting-ip": "203.0.113.7",
      "cf-ray": "ray-id",
      cookie: "session=abc",
      host: "llm-proxy.internal",
      "content-length": "42",
      "x-forwarded-for": "203.0.113.7",
      "x-auth-token": TOKEN_A,
      "content-type": "application/json",
      accept: "text/event-stream",
      "user-agent": "omp-test/1.0",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "tools-2024-04-04",
      "x-opencode-session": "session-123",
      "x-client-request-id": "req-1",
    });

  test("drops sensitive headers and injects x-api-key real credential", () => {
    const out = buildUpstreamHeaders(incoming(), { header: "x-api-key", prefix: "" }, REAL_KEY);
    expect(out.get("x-api-key")).toBe(REAL_KEY);
    expect(out.has("authorization")).toBe(false);
    expect(out.has("x-goog-api-key")).toBe(false);
    expect(out.has("api-key")).toBe(false);
    expect(out.has("cf-aig-authorization")).toBe(false);
    expect(out.has("cookie")).toBe(false);
    expect(out.has("host")).toBe(false);
    expect(out.has("content-length")).toBe(false);
    expect(out.has("x-forwarded-for")).toBe(false);
    expect(out.has("x-auth-token")).toBe(false);
    expect(out.get("content-type")).toBe("application/json");
    expect(out.get("accept")).toBe("text/event-stream");
    expect(out.get("user-agent")).toBe("omp-test/1.0");
    expect(out.get("anthropic-version")).toBe("2023-06-01");
    expect(out.get("anthropic-beta")).toBe("tools-2024-04-04");
    expect(out.get("x-opencode-session")).toBe("session-123");
    expect(out.get("x-client-request-id")).toBe("req-1");
    for (const [name] of out) {
      expect(name.startsWith("cf-")).toBe(false);
      expect(out.get(name)).not.toContain(TOKEN_A);
    }
  });

  test("injects Authorization: Bearer and never forwards the container credential", () => {
    const out = buildUpstreamHeaders(incoming(), { header: "Authorization", prefix: "Bearer " }, REAL_KEY);
    expect(out.get("authorization")).toBe(`Bearer ${REAL_KEY}`);
    expect(out.has("x-api-key")).toBe(false);
    expect(out.get("x-goog-api-key")).toBeNull();
  });

  test("injects cf-aig-authorization for Cloudflare AI Gateway", () => {
    const out = buildUpstreamHeaders(
      incoming(),
      { header: "cf-aig-authorization", prefix: "Bearer " },
      REAL_KEY,
    );
    expect(out.get("cf-aig-authorization")).toBe(`Bearer ${REAL_KEY}`);
    expect(out.has("authorization")).toBe(false);
    expect(out.has("cf-ray")).toBe(false);
  });
});

describe("buildUpstreamInit", () => {
  test("always sets redirect: manual", () => {
    const headers = new Headers({ "content-type": "application/json" });
    const init = buildUpstreamInit("POST", headers, '{"ok":true}');
    expect(init).toEqual({ method: "POST", headers, body: '{"ok":true}', redirect: "manual" });
  });

  test("accepts a null body", () => {
    const init = buildUpstreamInit("POST", new Headers(), null);
    expect(init.redirect).toBe("manual");
    expect(init.body).toBeNull();
  });

  test("forwards the abort signal when provided", () => {
    const headers = new Headers({ "content-type": "application/json" });
    const controller = new AbortController();
    const init = buildUpstreamInit("POST", headers, '{"ok":true}', controller.signal);
    expect(init).toEqual({
      method: "POST",
      headers,
      body: '{"ok":true}',
      redirect: "manual",
      signal: controller.signal,
    });
  });
});
