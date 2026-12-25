import { describe, expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrichProxyAliasesCompat } from "../../packages/runner/src/alias-compat";
import {
  capabilityHostsYaml,
  type ModelsProxyAliasProvider,
  type ModelsProxyMode,
} from "../../packages/runner/src/models-synthesis";
import { createInMemoryAuthStorage } from "../../packages/runner/src/runner";

const PROXY_HOST = "llm-proxy.internal";

const OPENCODE_GO_ALIAS: ModelsProxyAliasProvider = {
  alias: "b0-opencode-go",
  api: "openai-completions",
  upstreamProvider: "opencode-go",
  upstreamBaseUrl: "https://opencode.ai/inference/go/v1",
  models: [{ id: "deepseek-v4.1-flash", api: "openai-completions" }],
};

const SSE_OK = [
  `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}`,
  "",
  `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
  "",
  "data: [DONE]",
  "",
].join("\n");

async function withParsedModelsYaml<T>(
  yaml: string,
  inspect: (registry: ModelRegistry, dir: string) => T | Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "alias-compat-"));
  try {
    await writeFile(join(dir, "models.yml"), yaml, "utf8");
    const authStorage = await createInMemoryAuthStorage();
    try {
      const registry = new ModelRegistry(authStorage, join(dir, "models.yml"));
      return await inspect(registry, dir);
    } finally {
      authStorage.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function requireEnriched(proxyMode: ModelsProxyMode): ModelsProxyMode {
  const enriched = enrichProxyAliasesCompat(proxyMode);
  if (enriched === undefined) throw new Error("expected enriched proxy mode");
  return enriched;
}

async function countStreamRequests(
  registry: ModelRegistry,
  provider: string,
  modelId: string,
  dir: string,
): Promise<number> {
  const model = registry.find(provider, modelId);
  if (model === undefined) throw new Error(`expected model ${provider}/${modelId}`);
  let requests = 0;
  const fetchMock = async (): Promise<Response> => {
    requests += 1;
    return new Response(SSE_OK, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  const stream = streamSimple(
    model,
    { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
    {
      apiKey: "test-key",
      reasoning: "high" as Effort,
      fetch: fetchMock,
      maxHttpAttempts: 1,
      maxRetryDelayMs: 0,
      thinkingCapabilityDbPath: join(dir, "thinking-capability.json"),
    },
  );
  await stream.result();
  return requests;
}

describe("enrichProxyAliasesCompat (pure projection)", () => {
  test("returns undefined and alias-less modes unchanged", () => {
    expect(enrichProxyAliasesCompat(undefined)).toBeUndefined();
    const noAliases: ModelsProxyMode = { host: PROXY_HOST, builtinProviders: [] };
    expect(enrichProxyAliasesCompat(noAliases)).toBe(noAliases);
  });

  test("does not mutate input and projects only allowlisted compat fields", () => {
    const mode: ModelsProxyMode = {
      host: PROXY_HOST,
      aliases: [OPENCODE_GO_ALIAS],
    };
    const snapshot = JSON.stringify(mode);
    const enriched = enrichProxyAliasesCompat(mode);
    expect(enriched).not.toBe(mode);
    expect(JSON.stringify(mode)).toBe(snapshot);
    expect(mode.aliases?.[0]?.models?.[0]?.compat).toBeUndefined();

    const compat = enriched?.aliases?.[0]?.models?.[0]?.compat;
    expect(compat).toBeDefined();
    expect(compat?.supportsStore).toBe(false);
    expect(compat?.supportsToolChoice).toBe(false);
    expect(compat?.supportsForcedToolChoice).toBe(false);
    expect(compat?.thinkingFormat).toBe("openai");
    for (const internalKey of [
      "isOpenRouterHost",
      "isVercelGatewayHost",
      "wireModelIdMode",
      "samplingParameters",
      "supportsNamedToolChoice",
      "supportsSamplingParams",
      "supportsPenaltyAndStopParams",
      "supportsPromptCacheKey",
      "clampOutputToModelMax",
      "dropThinkingWhenReasoningEffort",
      "includeEncryptedReasoning",
      "qwenPreserveThinking",
      "zaiPreservedThinking",
      "zaiReasoningEffortDialect",
      "nativeKimiK3Reasoning",
      "omitReasoningEffort",
    ]) {
      expect(compat).not.toHaveProperty(internalKey);
    }
    // The bundled "mixed" toolStrictMode is rejected by ApiCompatSchema, so it is dropped.
    expect(compat).not.toHaveProperty("toolStrictMode");
    const whenThinking = compat?.whenThinking as Record<string, unknown> | undefined;
    expect(whenThinking).toBeDefined();
    expect(whenThinking).not.toHaveProperty("samplingParameters");
    expect(whenThinking).not.toHaveProperty("wireModelIdMode");
  });

  test("explicit model.compat wins over projected upstream compat", () => {
    const mode: ModelsProxyMode = {
      host: PROXY_HOST,
      aliases: [
        {
          ...OPENCODE_GO_ALIAS,
          models: [
            {
              id: "deepseek-v4.1-flash",
              api: "openai-completions",
              compat: {
                supportsStore: true,
                supportsToolChoice: true,
                thinkingFormat: "zai",
              },
            },
          ],
        },
      ],
    };
    const compat = enrichProxyAliasesCompat(mode)?.aliases?.[0]?.models?.[0]?.compat;
    expect(compat?.supportsStore).toBe(true);
    expect(compat?.supportsToolChoice).toBe(true);
    expect(compat?.thinkingFormat).toBe("zai");
    // Projected fields the explicit compat did not name still fill in.
    expect(compat?.maxTokensField).toBe("max_completion_tokens");
  });

  test("explicit model.compat is allowlist and schema gated after merging", () => {
    const mode: ModelsProxyMode = {
      host: PROXY_HOST,
      aliases: [
        {
          ...OPENCODE_GO_ALIAS,
          models: [
            {
              id: "deepseek-v4.1-flash",
              api: "openai-completions",
              compat: {
                supportsStore: true,
                toolStrictMode: "mixed",
                temperature: 0.7,
              },
            },
          ],
        },
      ],
    };
    const compat = enrichProxyAliasesCompat(mode)?.aliases?.[0]?.models?.[0]?.compat;
    expect(compat?.supportsStore).toBe(true);
    expect(compat).not.toHaveProperty("toolStrictMode");
    expect(compat).not.toHaveProperty("temperature");
    expect(compat?.maxTokensField).toBe("max_completion_tokens");
  });

  test("leaves aliases without upstream metadata untouched", () => {
    const mode: ModelsProxyMode = {
      host: PROXY_HOST,
      aliases: [
        { alias: "b1-plain", api: "openai-completions", models: [{ id: "plain-model" }] },
        { alias: "b0-openrouter", api: null, wideScopeModelIds: ["openai/gpt-5"] },
      ],
    };
    const enriched = enrichProxyAliasesCompat(mode);
    expect(enriched?.aliases).toEqual(mode.aliases);
    expect(enriched?.aliases?.[0]?.models?.[0]?.compat).toBeUndefined();
    expect(enriched?.aliases?.[1]?.upstreamProvider).toBeUndefined();
  });

  test("alias-only explicit model.compat is allowlist and schema gated without upstream metadata", () => {
    const mode: ModelsProxyMode = {
      host: PROXY_HOST,
      aliases: [
        {
          alias: "b1-plain",
          api: "openai-completions",
          models: [
            {
              id: "plain-model",
              compat: {
                supportsStore: false,
                toolStrictMode: "mixed",
                temperature: 0.5,
              },
            },
          ],
        },
      ],
    };
    const enriched = requireEnriched(mode);
    const compat = enriched.aliases?.[0]?.models?.[0]?.compat;
    expect(compat).toEqual({ supportsStore: false });
    const yaml = capabilityHostsYaml([], enriched);
    expect(yaml).toContain("supportsStore: false");
    expect(yaml).not.toContain("toolStrictMode");
    expect(yaml).not.toContain("temperature");
  });

  test("explicit model.compat with only invalid keys is omitted", () => {
    const mode: ModelsProxyMode = {
      host: PROXY_HOST,
      aliases: [
        {
          alias: "b1-plain",
          api: "openai-completions",
          models: [
            {
              id: "plain-model",
              compat: { toolStrictMode: "mixed", temperature: 0.5 },
            },
          ],
        },
      ],
    };
    const enriched = requireEnriched(mode);
    expect(enriched.aliases?.[0]?.models?.[0]).not.toHaveProperty("compat");
    const yaml = capabilityHostsYaml([], enriched);
    expect(yaml).not.toContain("compat:");
  });
});

describe("ModelRegistry loaded enriched alias models", () => {
  test("b0-opencode-go/deepseek-v4.1-flash clears dialectUnverified and keeps upstream flags", async () => {
    const enriched = requireEnriched({ host: PROXY_HOST, aliases: [OPENCODE_GO_ALIAS] });
    const yaml = capabilityHostsYaml([], enriched);
    expect(yaml).not.toContain("isOpenRouterHost");
    expect(yaml).not.toContain("wireModelIdMode");
    expect(yaml).not.toContain("samplingParameters");
    expect(yaml).not.toContain("toolStrictMode");
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.getProviderBaseUrl("b0-opencode-go")).toBe(
        `https://${PROXY_HOST}/b0-opencode-go`,
      );
      const model = registry.find("b0-opencode-go", "deepseek-v4.1-flash");
      expect(model).toBeDefined();
      expect(model?.thinking?.dialectUnverified).toBeFalsy();
      const compat = model?.compat as Record<string, unknown> | undefined;
      expect(compat?.supportsStore).toBe(false);
      expect(compat?.supportsToolChoice).toBe(false);
      expect(compat?.supportsForcedToolChoice).toBe(false);
      expect(model?.baseUrl).toBe(`https://${PROXY_HOST}/b0-opencode-go`);
      const compatConfig = model?.compatConfig as { thinkingFormat?: string } | undefined;
      expect(compatConfig?.thinkingFormat).toBe("openai");
    });
  });

  test("opencode-go alias with a non-bundled base URL rebuilds via host dialect resolution", async () => {
    const alias: ModelsProxyAliasProvider = {
      alias: "b0-opencode-go",
      api: "openai-completions",
      upstreamProvider: "opencode-go",
      upstreamBaseUrl: "https://opencode.ai/zen/go/v1",
      models: [{ id: "deepseek-v4.1-flash", api: "openai-completions" }],
    };
    const enriched = requireEnriched({ host: PROXY_HOST, aliases: [alias] });
    const yaml = capabilityHostsYaml([], enriched);
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      const model = registry.find("b0-opencode-go", "deepseek-v4.1-flash");
      expect(model).toBeDefined();
      expect(model?.thinking?.dialectUnverified).toBeFalsy();
      expect(model?.baseUrl).toBe(`https://${PROXY_HOST}/b0-opencode-go`);
    });
  });

  test("streamSimple on the enriched alias sends exactly 1 HTTP request (0 thinking probes)", async () => {
    const enriched = requireEnriched({ host: PROXY_HOST, aliases: [OPENCODE_GO_ALIAS] });
    const yaml = capabilityHostsYaml([], enriched);
    await withParsedModelsYaml(yaml, async (registry, dir) => {
      expect(registry.getError()).toBeUndefined();
      expect(
        await countStreamRequests(registry, "b0-opencode-go", "deepseek-v4.1-flash", dir),
      ).toBe(1);
    });
  });

  test("unenriched alias triggers thinking probes (control for the request counter)", async () => {
    const raw: ModelsProxyMode = { host: PROXY_HOST, aliases: [OPENCODE_GO_ALIAS] };
    const yaml = capabilityHostsYaml([], raw);
    await withParsedModelsYaml(yaml, async (registry, dir) => {
      expect(registry.getError()).toBeUndefined();
      const model = registry.find("b0-opencode-go", "deepseek-v4.1-flash");
      expect(model?.thinking?.dialectUnverified).toBe(true);
      expect(
        await countStreamRequests(registry, "b0-opencode-go", "deepseek-v4.1-flash", dir),
      ).toBeGreaterThan(1);
    });
  });

  test("builtin aliases clear dialectUnverified", async () => {
    const aliases: ModelsProxyAliasProvider[] = [
      {
        alias: "b0-opencode-zen",
        api: "openai-completions",
        upstreamProvider: "opencode-zen",
        upstreamBaseUrl: "https://opencode.ai/inference/v1",
        models: [{ id: "big-pickle", api: "openai-completions" }],
      },
      {
        alias: "b0-deepseek",
        api: "openai-completions",
        upstreamProvider: "deepseek",
        upstreamBaseUrl: "https://api.deepseek.com",
        models: [{ id: "deepseek-v4-flash", api: "openai-completions" }],
      },
    ];
    const enriched = requireEnriched({ host: PROXY_HOST, aliases });
    const yaml = capabilityHostsYaml([], enriched);
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      for (const [alias, modelId] of [
        ["b0-opencode-zen", "big-pickle"],
        ["b0-deepseek", "deepseek-v4-flash"],
      ] as const) {
        const model = registry.find(alias, modelId);
        expect(model).toBeDefined();
        expect(model?.thinking?.dialectUnverified).toBeFalsy();
        expect(model?.baseUrl).toBe(`https://${PROXY_HOST}/${alias}`);
      }
    });
  });

  test("custom reasoning:false on unknown host gets no fabricated compat", async () => {
    const alias: ModelsProxyAliasProvider = {
      alias: "b0-acme",
      api: "openai-completions",
      upstreamProvider: "acme",
      upstreamBaseUrl: "https://llm.acme.invalid/v1",
      models: [{ id: "acme-model", api: "openai-completions", reasoning: false }],
    };
    const enriched = requireEnriched({ host: PROXY_HOST, aliases: [alias] });
    expect(enriched.aliases?.[0]?.models?.[0]?.compat).toBeUndefined();
    const yaml = capabilityHostsYaml([], enriched);
    expect(yaml).not.toContain("compat:");
    expect(yaml).not.toContain("thinkingFormat");
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      const model = registry.find("b0-acme", "acme-model");
      expect(model).toBeDefined();
      expect(model?.compatConfig).toBeUndefined();
    });
  });

  test("custom provider id colliding with a catalog provider gets no fabricated compat", async () => {
    const alias: ModelsProxyAliasProvider = {
      alias: "b0-acme",
      api: "openai-completions",
      upstreamProvider: "openai",
      upstreamBaseUrl: "https://llm.acme.invalid/v1",
      models: [{ id: "gpt-5", api: "openai-completions" }],
    };
    const enriched = requireEnriched({ host: PROXY_HOST, aliases: [alias] });
    expect(enriched.aliases?.[0]?.models?.[0]?.compat).toBeUndefined();
    const yaml = capabilityHostsYaml([], enriched);
    expect(yaml).not.toContain("compat:");
    expect(yaml).not.toContain("thinkingFormat");
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      const model = registry.find("b0-acme", "gpt-5");
      expect(model).toBeDefined();
      expect(model?.thinking?.dialectUnverified).toBe(true);
      expect(model?.compatConfig).toBeUndefined();
    });
  });

  test("unknown custom host keeps dialectUnverified and gets no fabricated compat", async () => {
    const alias: ModelsProxyAliasProvider = {
      alias: "b0-acme",
      api: "openai-completions",
      upstreamProvider: "acme",
      upstreamBaseUrl: "https://llm.acme.invalid/v1",
      models: [{ id: "acme-model", api: "openai-completions" }],
    };
    const mode: ModelsProxyMode = { host: PROXY_HOST, aliases: [alias] };
    const enriched = requireEnriched(mode);
    expect(enriched.aliases?.[0]?.models?.[0]?.compat).toBeUndefined();
    const yaml = capabilityHostsYaml([], enriched);
    expect(yaml).not.toContain("compat:");
    expect(yaml).not.toContain("thinkingFormat");
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      const model = registry.find("b0-acme", "acme-model");
      expect(model).toBeDefined();
      expect(model?.thinking?.dialectUnverified).toBe(true);
      expect(model?.compatConfig).toBeUndefined();
    });
  });

  test("wideScopeModelIds alias stays schema-valid", async () => {
    const alias: ModelsProxyAliasProvider = {
      alias: "b0-openrouter",
      api: null,
      wideScopeModelIds: ["openai/gpt-5"],
      upstreamProvider: "openrouter",
      upstreamBaseUrl: "https://openrouter.ai/api/v1",
    };
    const enriched = requireEnriched({ host: PROXY_HOST, aliases: [alias] });
    expect(enriched.aliases?.[0]).toEqual(alias);
    const yaml = capabilityHostsYaml([], enriched);
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.getProviderBaseUrl("b0-openrouter")).toBe(
        `https://${PROXY_HOST}/b0-openrouter`,
      );
    });
  });
});
