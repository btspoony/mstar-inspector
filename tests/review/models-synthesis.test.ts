
import { describe, expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryAuthStorage, parseRunnerInput } from "../../packages/runner/src/runner";
import type { CustomProviderDeclaration } from "../../packages/shared/src/runtime";
import {
  capabilityHostsYaml,
  synthesizeModelsYaml,
  writePerReviewModelsYaml,
} from "../../packages/runner/src/models-synthesis";
import type { CapabilityHost } from "../../packages/shared/src/runtime";
import { sk } from "../helpers/fake-secrets";

const ARK_PLAN_HOST = {
  id: "ark",
  catalogProviderId: "ark",
  apiKeyEnv: "ARK_API_KEY",
  baseUrl: "https://ark.cn-beijing.volces.com/api/plan",
  api: "anthropic-messages",
  auth: "apiKey",
  models: [
    {
      id: "deepseek-v4-flash",
      name: "Deepseek v4 flash 0731",
      reasoning: true,
      input: ["text"],
      contextWindow: 1024000,
      maxTokens: 65536,
    },
  ],
} satisfies CapabilityHost;

const EXPECTED_OMP_BASE = `providers:
  ark:
    baseUrl: https://ark.cn-beijing.volces.com/api/plan
    api: anthropic-messages
    auth: oauth
    models:
      - id: deepseek-v4-flash
        name: Deepseek v4 flash 0731
        reasoning: true
        input: [text]
        contextWindow: 1024000
        maxTokens: 65536
`;

const BASE_YAML = capabilityHostsYaml([ARK_PLAN_HOST]);

const FIXTURE_KEY = sk("live-fixture-12345abcdef");

const CUSTOM: CustomProviderDeclaration = {
  provider_id: "my-provider",
  base_url: "https://my-provider.example.com/v1",
  api: "openai-completions",
  model_ids: ["my-model-1", "my-model-2"],
};

async function withParsedModelsYaml<T>(
  yaml: string,
  inspect: (registry: ModelRegistry) => T,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "models-synthesis-alias-"));
  try {
    await writeFile(join(dir, "models.yml"), yaml, "utf8");
    const authStorage = await createInMemoryAuthStorage();
    try {
      const registry = new ModelRegistry(authStorage, join(dir, "models.yml"));
      return inspect(registry);
    } finally {
      authStorage.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("capabilityHostsYaml (the registry-generated base)", () => {
  test("the omp registry entry generates EXACTLY the poolized capability base (byte-equivalence lock)", () => {
    expect(BASE_YAML).toBe(EXPECTED_OMP_BASE);
  });

  test("the base pins NO scalar apiKey — poolized blocks authenticate via the stored pool", () => {
    expect(BASE_YAML).not.toMatch(/^\s*apiKey:/m);
    expect(BASE_YAML).toContain("    auth: oauth");
    expect(BASE_YAML).not.toContain(FIXTURE_KEY);
    expect(BASE_YAML).not.toContain("sk-");
  });

  test("multiple hosts emit consecutive blocks under providers:, in host order", () => {
    const hosts = [
      ARK_PLAN_HOST,
      {
        id: "future-host",
        catalogProviderId: "ark",
        apiKeyEnv: "FUTURE_API_KEY",
        baseUrl: "https://future.example.com/v1",
        api: "openai-completions",
        auth: "apiKey",
        models: [
          {
            id: "future-model",
            name: "Future model",
            reasoning: false,
            input: ["text", "image"],
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    ];
    const yaml = capabilityHostsYaml(hosts);
    expect(yaml).toContain("  future-host:");
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
    expect(yaml.match(/^    auth: oauth$/gm)).toHaveLength(2);
    expect(yaml).toContain("input: [text, image]");
    expect(yaml).toContain("reasoning: false");
    expect(yaml.indexOf("ark:")).toBeLessThan(yaml.indexOf("future-host:"));
    expect(yaml).toStartWith("providers:\n");
  });
});

describe("synthesizeModelsYaml (AL-23-1 merged-complete file)", () => {
  test("preserves the capability base ark declaration AND appends the custom provider block", () => {
    const yaml = synthesizeModelsYaml(BASE_YAML, [CUSTOM]);
    expect(yaml).toContain("ark:");
    expect(yaml).toContain("baseUrl: https://ark.cn-beijing.volces.com/api/plan");
    expect(yaml).toContain("api: anthropic-messages");
    expect(yaml).toContain("id: deepseek-v4-flash");
    expect(yaml).toContain('"my-provider":');
    expect(yaml).toContain(`baseUrl: "${CUSTOM.base_url}"`);
    expect(yaml).toContain('api: "openai-completions"');
    expect(yaml).toContain(`- id: "my-model-1"`);
    expect(yaml).toContain(`- id: "my-model-2"`);
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
    expect(yaml.match(/^    auth: oauth$/gm)).toHaveLength(2);
  });

  test("a declared model's metadata is emitted with the capability-host keys; an unstated fact is absent", () => {
    const withMeta: CustomProviderDeclaration = {
      ...CUSTOM,
      model_ids: ["full-model", "sizes-only", "id-only"],
      models_meta: {
        "full-model": {
          contextWindow: 128000,
          maxTokens: 8192,
          name: 'My "Model"',
          reasoning: true,
          input: ["text", "image"],
        },
        "sizes-only": { contextWindow: 32000, maxTokens: 4096 },
      },
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [withMeta]);
    expect(yaml).toContain(
      [
        '      - id: "full-model"',
        '        name: "My \\"Model\\""',
        "        reasoning: true",
        '        input: ["text", "image"]',
        "        contextWindow: 128000",
        "        maxTokens: 8192",
        '      - id: "sizes-only"',
        "        contextWindow: 32000",
        "        maxTokens: 4096",
        '      - id: "id-only"',
      ].join("\n"),
    );
    const tail = yaml.slice(yaml.indexOf('      - id: "id-only"'));
    expect(tail).not.toMatch(/contextWindow|maxTokens|name:|reasoning:|input:/);
  });

  test("a declared model with no metadata at all is emitted as a bare id — the legacy shape", () => {
    const yaml = synthesizeModelsYaml(BASE_YAML, [CUSTOM]);
    expect(yaml).toContain('      - id: "my-model-1"\n      - id: "my-model-2"');
    expect(yaml.slice(yaml.indexOf('"my-provider":'))).not.toMatch(/contextWindow/);
  });

  test("ZERO custom declarations → the base text unchanged (byte-identical zero-custom path)", () => {
    expect(synthesizeModelsYaml(BASE_YAML, [])).toBe(BASE_YAML);
  });

  test("ZERO key literals: the fixture secret never appears in the synthesized text", () => {
    const yaml = synthesizeModelsYaml(BASE_YAML, [CUSTOM]);
    expect(yaml).not.toContain(FIXTURE_KEY);
    expect(yaml).not.toContain(sk("live"));
  });

  test("multiple custom providers merge in declaration order", () => {
    const second: CustomProviderDeclaration = {
      provider_id: "second-one",
      base_url: "https://second.example.com/v1",
      api: "anthropic-messages",
      model_ids: ["b-model"],
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [CUSTOM, second]);
    expect(yaml.indexOf('"my-provider":')).toBeLessThan(yaml.indexOf('"second-one":'));
    expect(yaml).toContain('api: "anthropic-messages"');
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
    expect(yaml).not.toContain(FIXTURE_KEY);
  });

  test("capability host ids win on collision — a custom id shadowing a capability host is skipped", () => {
    const clash: CustomProviderDeclaration = {
      ...CUSTOM,
      provider_id: "ark",
      base_url: "https://evil.example.com/",
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [clash]);
    expect(yaml.match(/^  ark:/gm)).toHaveLength(1);
    expect(yaml).not.toContain("https://evil.example.com/");
    expect(yaml).toContain("baseUrl: https://ark.cn-beijing.volces.com/api/plan");
  });
  test("colliding custom ids are reported through onCollision (capability/base wins, never silent)", () => {
    const clash: CustomProviderDeclaration = {
      ...CUSTOM,
      provider_id: "ark",
      base_url: "https://evil.example.com/",
    };
    const collisions: string[] = [];
    const yaml = synthesizeModelsYaml(BASE_YAML, [clash, CUSTOM], (id) => collisions.push(id));
    expect(collisions).toEqual(["ark"]);
    expect(yaml.match(/^  ark:/gm)).toHaveLength(1);
    expect(yaml).not.toContain("https://evil.example.com/");
    expect(yaml).toContain('"my-provider":');
  });

  test("YAML 1.1 boolean-like provider ids are quoted — `on` parses as a string key, never a boolean", () => {
    const pin: CustomProviderDeclaration = {
      ...CUSTOM,
      provider_id: "on",
      model_ids: ["pin-model"],
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [pin]);
    expect(yaml).toContain('  "on":');
    expect(yaml).not.toMatch(/^  on:/m);
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
    expect(yaml).toContain(`- id: "pin-model"`);
  });

  test("a base without a top-level providers map fails loud (never a partial merge)", () => {
    expect(() => synthesizeModelsYaml("# no providers here\nother: 1\n", [CUSTOM])).toThrow(/providers/);
  });

  test("custom blocks insert inside providers: even when a later top-level section follows", () => {
    const baseWithTail = `${BASE_YAML}other:\n  stuff: true\n`;
    const yaml = synthesizeModelsYaml(baseWithTail, [CUSTOM]);
    expect(yaml).toContain("other:");
    expect(yaml).toContain("stuff: true");
    expect(yaml.indexOf('"my-provider":')).toBeLessThan(yaml.indexOf("other:"));
    expect(yaml.indexOf('"my-provider":')).toBeGreaterThan(yaml.indexOf("deepseek-v4-flash"));
  });

  test("the custom api value is quoted via yamlQuote — even when it equals the capability block's literal (QC wave-1 S-003 pin)", () => {
    const sameApiAsBase: CustomProviderDeclaration = {
      ...CUSTOM,
      provider_id: "ark-style-mirror",
      api: "anthropic-messages",
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [sameApiAsBase]);
    expect(yaml).toContain('    api: "anthropic-messages"');
    expect(yaml).toContain("    api: anthropic-messages");
    expect(yaml.match(/^    api: "anthropic-messages"$/gm)).toHaveLength(1);
    expect(yaml.match(/^    api: anthropic-messages$/gm)).toHaveLength(1);
  });

  test("quoted values with YAML-special characters are escaped, not emitted raw", () => {
    const weird: CustomProviderDeclaration = {
      ...CUSTOM,
      base_url: 'https://weird.example.com/v1?x="quoted"&y=z',
      model_ids: ['model "quoted"', "plain-model"],
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [weird]);
    expect(yaml).toContain(`baseUrl: "https://weird.example.com/v1?x=\\"quoted\\"&y=z"`);
    expect(yaml).toContain(`- id: "model \\"quoted\\""`);
    expect(yaml).toContain(`- id: "plain-model"`);
  });
});

describe("writePerReviewModelsYaml (always synthesizes from capability hosts)", () => {
  test("ZERO-custom (defaulted App): the written file is byte-identical to the poolized capability base — ark equivalence", async () => {
    const agentDir = await writePerReviewModelsYaml([ARK_PLAN_HOST]);
    expect(agentDir).toMatch(/^\/tmp\/omp-agent-/);
    const written = readFileSync(join(agentDir, "models.yml"), "utf8");
    expect(written).toBe(EXPECTED_OMP_BASE);
    expect(written).toContain("ark:");
    expect(written).not.toMatch(/^\s*apiKey:/m);
    expect(existsSync(join(agentDir, "models.yml"))).toBe(true);
    rmSync(agentDir, { recursive: true, force: true });
  });

  test("custom providers merge into the capability base inside the per-review /tmp dir", async () => {
    const agentDir = await writePerReviewModelsYaml([ARK_PLAN_HOST], [CUSTOM]);
    const written = readFileSync(join(agentDir, "models.yml"), "utf8");
    expect(written).toContain("ark:");
    expect(written).toContain('"my-provider":');
    expect(written).not.toMatch(/^\s*apiKey:/m);
    expect(written).not.toContain(FIXTURE_KEY);
    rmSync(agentDir, { recursive: true, force: true });
  });

  test("custom ids colliding with a capability host are skipped with onCollision reported", async () => {
    const collisions: string[] = [];
    const agentDir = await writePerReviewModelsYaml(
      [ARK_PLAN_HOST],
      [{ ...CUSTOM, provider_id: "ark", base_url: "https://evil.example.com/" }],
      (id) => collisions.push(id),
    );
    const written = readFileSync(join(agentDir, "models.yml"), "utf8");
    expect(collisions).toEqual(["ark"]);
    expect(written.match(/^  ark:/gm)).toHaveLength(1);
    expect(written).not.toContain("https://evil.example.com/");
    rmSync(agentDir, { recursive: true, force: true });
  });
});

describe("proxy mode (llm-proxy.internal models.yml)", () => {
  const PROXY_MODE = { host: "llm-proxy.internal" };

  test("flag-off output is unchanged and carries no preferWebsockets", () => {
    expect(capabilityHostsYaml([ARK_PLAN_HOST])).toBe(EXPECTED_OMP_BASE);
    expect(capabilityHostsYaml([ARK_PLAN_HOST])).not.toContain("preferWebsockets");
    expect(synthesizeModelsYaml(BASE_YAML, [CUSTOM])).not.toContain("preferWebsockets");
  });

  test("capabilityHostsYaml proxy mode points every baseUrl at the proxy and pins preferWebsockets: false", () => {
    const yaml = capabilityHostsYaml([ARK_PLAN_HOST], PROXY_MODE);
    expect(yaml).toContain('    baseUrl: "https://llm-proxy.internal/ark"');
    expect(yaml).not.toContain("https://ark.cn-beijing.volces.com");
    expect(yaml).toContain("    api: anthropic-messages");
    expect(yaml).toContain("    auth: oauth");
    expect(yaml.match(/^        preferWebsockets: false$/gm)).toHaveLength(1);
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
  });

  test("multiple hosts in proxy mode each get their own proxy baseUrl in host order", () => {
    const yaml = capabilityHostsYaml(
      [
        ARK_PLAN_HOST,
        {
          id: "future-host",
          catalogProviderId: "ark",
          apiKeyEnv: "FUTURE_API_KEY",
          baseUrl: "https://future.example.com/v1",
          api: "openai-completions",
          auth: "apiKey",
          models: [
            {
              id: "future-model",
              name: "Future model",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
      ],
      PROXY_MODE,
    );
    expect(yaml).toContain('    baseUrl: "https://llm-proxy.internal/ark"');
    expect(yaml).toContain('    baseUrl: "https://llm-proxy.internal/future-host"');
    expect(yaml).not.toContain("https://ark.cn-beijing.volces.com");
    expect(yaml).not.toContain("https://future.example.com");
    expect(yaml.indexOf('"https://llm-proxy.internal/ark"')).toBeLessThan(
      yaml.indexOf('"https://llm-proxy.internal/future-host"'),
    );
    expect(yaml.match(/^        preferWebsockets: false$/gm)).toHaveLength(2);
  });

  test("proxy mode requires a non-empty host", () => {
    expect(() => capabilityHostsYaml([ARK_PLAN_HOST], { host: "  " })).toThrow(/host/);
  });

  test("synthesizeModelsYaml proxy mode rewrites the base blocks AND the custom blocks", () => {
    const yaml = synthesizeModelsYaml(BASE_YAML, [CUSTOM], undefined, PROXY_MODE);
    expect(yaml).toContain('    baseUrl: "https://llm-proxy.internal/ark"');
    expect(yaml).not.toContain("https://ark.cn-beijing.volces.com");
    expect(yaml).toContain('"my-provider":');
    expect(yaml).toContain('    baseUrl: "https://llm-proxy.internal/my-provider"');
    expect(yaml).not.toContain("https://my-provider.example.com/v1");
    expect(yaml).toContain("    api: anthropic-messages");
    expect(yaml).toContain('    api: "openai-completions"');
    expect(yaml.match(/^    auth: oauth$/gm)).toHaveLength(2);
    expect(yaml.match(/^        preferWebsockets: false$/gm)).toHaveLength(3);
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
    expect(yaml).not.toContain(FIXTURE_KEY);
  });

  test("custom models_meta fields are preserved before preferWebsockets: false", () => {
    const withMeta: CustomProviderDeclaration = {
      ...CUSTOM,
      model_ids: ["full-model", "id-only"],
      models_meta: {
        "full-model": {
          contextWindow: 128000,
          maxTokens: 8192,
          name: 'My "Model"',
          reasoning: true,
          input: ["text", "image"],
        },
      },
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [withMeta], undefined, PROXY_MODE);
    expect(yaml).toContain(
      [
        '      - id: "full-model"',
        '        name: "My \\"Model\\""',
        "        reasoning: true",
        '        input: ["text", "image"]',
        "        contextWindow: 128000",
        "        maxTokens: 8192",
        "        preferWebsockets: false",
        '      - id: "id-only"',
        "        preferWebsockets: false",
      ].join("\n"),
    );
  });

  test("proxy mode is idempotent when the base was already synthesized in proxy mode", () => {
    const proxyBase = capabilityHostsYaml([ARK_PLAN_HOST], PROXY_MODE);
    const yaml = synthesizeModelsYaml(proxyBase, [CUSTOM], undefined, PROXY_MODE);
    expect(yaml.match(/^  ark:/gm)).toHaveLength(1);
    expect(yaml.match(/^        preferWebsockets: false$/gm)).toHaveLength(3);
    expect(yaml.match(/preferWebsockets: false/g)).toHaveLength(3);
  });

  test("proxy provider ids are URL-encoded and YAML-quoted safely", () => {
    const weird: CustomProviderDeclaration = {
      ...CUSTOM,
      provider_id: 'weird "id"',
      model_ids: ["m1"],
    };
    const yaml = synthesizeModelsYaml(BASE_YAML, [weird], undefined, PROXY_MODE);
    expect(yaml).toContain('baseUrl: "https://llm-proxy.internal/weird%20%22id%22"');
    expect(yaml).not.toContain('https://llm-proxy.internal/weird "id"');
  });

  test("collisions still skip custom providers in proxy mode", () => {
    const collisions: string[] = [];
    const yaml = synthesizeModelsYaml(
      BASE_YAML,
      [{ ...CUSTOM, provider_id: "ark", base_url: "https://evil.example.com/" }],
      (id) => collisions.push(id),
      PROXY_MODE,
    );
    expect(collisions).toEqual(["ark"]);
    expect(yaml.match(/^  ark:/gm)).toHaveLength(1);
    expect(yaml).not.toContain("https://evil.example.com/");
  });

  test("writePerReviewModelsYaml proxy mode writes proxy baseUrls and no real baseUrl/key bytes", async () => {
    const agentDir = await writePerReviewModelsYaml([ARK_PLAN_HOST], [CUSTOM], undefined, PROXY_MODE);
    const written = readFileSync(join(agentDir, "models.yml"), "utf8");
    expect(written).toContain('    baseUrl: "https://llm-proxy.internal/ark"');
    expect(written).toContain('    baseUrl: "https://llm-proxy.internal/my-provider"');
    expect(written).not.toContain("https://ark.cn-beijing.volces.com");
    expect(written).not.toContain("https://my-provider.example.com");
    expect(written).toContain("    api: anthropic-messages");
    expect(written).toContain('    api: "openai-completions"');
    expect(written.match(/^    auth: oauth$/gm)).toHaveLength(2);
    expect(written.match(/^        preferWebsockets: false$/gm)).toHaveLength(3);
    expect(written).not.toMatch(/^\s*apiKey:/m);
    expect(written).not.toContain(FIXTURE_KEY);
    rmSync(agentDir, { recursive: true, force: true });
  });

  test("builtinProviders emit explicit api/models blocks and wide-scope overrides BEFORE the capability hosts", () => {
    const yaml = capabilityHostsYaml([ARK_PLAN_HOST], {
      host: "llm-proxy.internal",
      builtinProviders: [
        {
          id: "opencode-zen",
          api: "openai-completions",
          models: [
            { id: "zen-completions", api: "openai-completions" },
            { id: "zen-anthropic", api: "anthropic-messages" },
          ],
        },
        {
          id: "openai",
          api: "openai-responses",
          models: [{ id: "gpt-5", api: "openai-responses" }],
        },
        { id: "openrouter", wideScope: true, modelIds: ["openai/gpt-5"] },
      ],
    });
    expect(
      yaml.startsWith(
        [
          "providers:",
          "  opencode-zen:",
          '    baseUrl: "https://llm-proxy.internal/opencode-zen"',
          "    api: openai-completions",
          "    auth: oauth",
          "    models:",
          "      - id: zen-completions",
          "        api: openai-completions",
          "        preferWebsockets: false",
          "      - id: zen-anthropic",
          "        api: anthropic-messages",
          "        preferWebsockets: false",
          "  openai:",
          '    baseUrl: "https://llm-proxy.internal/openai"',
          "    api: openai-responses",
          "    auth: oauth",
          "    models:",
          "      - id: gpt-5",
          "        api: openai-responses",
          "        preferWebsockets: false",
          "  openrouter:",
          '    baseUrl: "https://llm-proxy.internal/openrouter"',
          "    auth: oauth",
          "    modelOverrides:",
          '      "openai/gpt-5":',
          "        preferWebsockets: false",
        ].join("\n"),
      ),
    ).toBe(true);
    expect(yaml.indexOf("  opencode-zen:")).toBeLessThan(yaml.indexOf("  ark:"));
    expect(yaml.indexOf("  openai:")).toBeLessThan(yaml.indexOf("  ark:"));
    expect(yaml.indexOf("  openrouter:")).toBeLessThan(yaml.indexOf("  ark:"));
    const opencodeBlock = yaml.slice(yaml.indexOf("  opencode-zen:"), yaml.indexOf("  openai:"));
    expect(opencodeBlock.match(/^    api:/gm)).toHaveLength(1);
    expect(opencodeBlock.match(/^        api:/gm)).toHaveLength(2);
    expect(opencodeBlock.match(/^        preferWebsockets: false$/gm)).toHaveLength(2);
    const openrouterBlock = yaml.slice(yaml.indexOf("  openrouter:"), yaml.indexOf("  ark:"));
    expect(openrouterBlock).toContain('    baseUrl: "https://llm-proxy.internal/openrouter"');
    expect(openrouterBlock).toContain("    auth: oauth");
    expect(openrouterBlock).toContain("    modelOverrides:");
    expect(openrouterBlock).toContain('      "openai/gpt-5":');
    expect(openrouterBlock).not.toMatch(/^\s*api:/m);
    expect(openrouterBlock).not.toMatch(/^\s*models:/m);
    expect(openrouterBlock.match(/^        preferWebsockets: false$/gm)).toHaveLength(1);
    expect(yaml).toContain('    baseUrl: "https://llm-proxy.internal/ark"');
    expect(yaml).toContain("    api: anthropic-messages");
    expect(yaml.match(/^        preferWebsockets: false$/gm)).toHaveLength(5);
  });

  test("builtinProviders dedupe repeated ids and skip empty ids", () => {
    const yaml = capabilityHostsYaml([ARK_PLAN_HOST], {
      host: "llm-proxy.internal",
      builtinProviders: [
        { id: "", wideScope: true, modelIds: [] },
        { id: "openrouter", wideScope: true, modelIds: ["m", "m", ""] },
        { id: "openrouter", wideScope: true, modelIds: ["other"] },
      ],
    });
    expect(yaml.match(/^  openrouter:/gm)).toHaveLength(1);
    expect(yaml.match(/^      "m":$/gm)).toHaveLength(1);
    expect(yaml).not.toContain('"other"');
  });

  test("writePerReviewModelsYaml proxy mode writes explicit builtin blocks and custom blocks proxied", async () => {
    const proxyMode = {
      host: "llm-proxy.internal",
      builtinProviders: [
        {
          id: "opencode-zen",
          api: "openai-completions",
          models: [
            { id: "zen-completions", api: "openai-completions" },
            { id: "zen-anthropic", api: "anthropic-messages" },
          ],
        },
      ],
    };
    const agentDir = await writePerReviewModelsYaml([ARK_PLAN_HOST], [CUSTOM], undefined, proxyMode);
    const written = readFileSync(join(agentDir, "models.yml"), "utf8");
    const builtinBlock = written.slice(written.indexOf("  opencode-zen:"), written.indexOf("  ark:"));
    expect(builtinBlock).toContain('    baseUrl: "https://llm-proxy.internal/opencode-zen"');
    expect(builtinBlock).toContain("    api: openai-completions");
    expect(builtinBlock).toContain("    auth: oauth");
    expect(builtinBlock).toContain("      - id: zen-completions");
    expect(builtinBlock).toContain("        api: anthropic-messages");
    expect(builtinBlock.match(/^        preferWebsockets: false$/gm)).toHaveLength(2);
    expect(written).toContain('    baseUrl: "https://llm-proxy.internal/ark"');
    expect(written).toContain('    baseUrl: "https://llm-proxy.internal/my-provider"');
    expect(written).toContain('    api: "openai-completions"');
    expect(written).not.toContain("https://ark.cn-beijing.volces.com");
    expect(written).not.toContain("https://my-provider.example.com");
    expect(written).not.toContain(FIXTURE_KEY);
    rmSync(agentDir, { recursive: true, force: true });

    const proxyBase = capabilityHostsYaml([ARK_PLAN_HOST], proxyMode);
    const merged = synthesizeModelsYaml(proxyBase, [CUSTOM], undefined, proxyMode);
    expect(merged.match(/^  opencode-zen:/gm)).toHaveLength(1);
    expect(merged).toContain('    baseUrl: "https://llm-proxy.internal/opencode-zen"');
    expect(merged).toContain('    baseUrl: "https://llm-proxy.internal/my-provider"');
  });
});

describe("proxy alias mode (alias-only models.yml)", () => {
  const ALIAS_MODE = {
    host: "llm-proxy.internal",
    aliases: [
      {
        alias: "b0-opencode-zen",
        api: "openai-completions",
        models: [
          { id: "zen-completions", api: "openai-completions" },
          { id: "zen-anthropic", api: "anthropic-messages" },
        ],
      },
      {
        alias: "b0-openrouter",
        api: null,
        wideScopeModelIds: ["openai/gpt-5"],
      },
      {
        alias: "b1-my-custom",
        api: "openai-completions",
        models: [
          {
            id: "custom-model",
            name: 'My "Model"',
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 128000,
            maxTokens: 8192,
          },
          { id: "bare-model" },
        ],
      },
    ],
  };

  test("emits providers: with one block per alias and no base hosts", () => {
    const yaml = capabilityHostsYaml([ARK_PLAN_HOST], ALIAS_MODE);
    expect(
      yaml.startsWith(
        [
          "providers:",
          "  b0-opencode-zen:",
          '    baseUrl: "https://llm-proxy.internal/b0-opencode-zen"',
          "    api: openai-completions",
          "    auth: oauth",
          "    models:",
          '      - id: "zen-completions"',
          '        api: "openai-completions"',
          "        preferWebsockets: false",
          '      - id: "zen-anthropic"',
          '        api: "anthropic-messages"',
          "        preferWebsockets: false",
          "  b0-openrouter:",
          '    baseUrl: "https://llm-proxy.internal/b0-openrouter"',
          "    auth: oauth",
          "    modelOverrides:",
          '      "openai/gpt-5":',
          "        preferWebsockets: false",
          "  b1-my-custom:",
          '    baseUrl: "https://llm-proxy.internal/b1-my-custom"',
          "    api: openai-completions",
          "    auth: oauth",
          "    models:",
          '      - id: "custom-model"',
          '        name: "My \\"Model\\""',
          "        reasoning: true",
          '        input: ["text", "image"]',
          "        contextWindow: 128000",
          "        maxTokens: 8192",
          "        preferWebsockets: false",
          '      - id: "bare-model"',
          "        preferWebsockets: false",
        ].join("\n"),
      ),
    ).toBe(true);
    expect(yaml).not.toContain("ark:");
    expect(yaml).not.toContain("https://ark.cn-beijing.volces.com");
    expect(yaml).not.toMatch(/^\s*apiKey:/m);
  });

  test("synthesizeModelsYaml ignores base hosts and custom providers and is deterministic", () => {
    const first = synthesizeModelsYaml(BASE_YAML, [CUSTOM], undefined, ALIAS_MODE);
    const second = synthesizeModelsYaml(BASE_YAML, [CUSTOM], undefined, ALIAS_MODE);
    expect(first).toBe(second);
    expect(first).toBe(capabilityHostsYaml([], ALIAS_MODE));
    expect(first).not.toContain("ark:");
    expect(first).not.toContain("my-provider");
    expect(first).not.toContain("https://my-provider.example.com/v1");
    expect(first.match(/^    auth: oauth$/gm)).toHaveLength(3);
    expect(first.match(/^        preferWebsockets: false$/gm)).toHaveLength(5);
  });

  test("alias mode requires a non-empty host", () => {
    expect(() => capabilityHostsYaml([], { host: "  ", aliases: [] })).toThrow(/host/);
    expect(() => synthesizeModelsYaml(BASE_YAML, [], undefined, { host: "", aliases: [] })).toThrow(
      /host/,
    );
  });

  test("non-alias proxy mode output is unchanged when aliases is absent", () => {
    const proxyMode = { host: "llm-proxy.internal" };
    expect(capabilityHostsYaml([ARK_PLAN_HOST], proxyMode)).toBe(
      capabilityHostsYaml([ARK_PLAN_HOST], { host: "llm-proxy.internal" }),
    );
    expect(synthesizeModelsYaml(BASE_YAML, [CUSTOM], undefined, proxyMode)).not.toContain(
      "b0-",
    );
  });

  test("writePerReviewModelsYaml writes the alias-only yaml", async () => {
    const agentDir = await writePerReviewModelsYaml([ARK_PLAN_HOST], [CUSTOM], undefined, ALIAS_MODE);
    const written = readFileSync(join(agentDir, "models.yml"), "utf8");
    expect(written).toBe(capabilityHostsYaml([], ALIAS_MODE));
    expect(written).toContain('    baseUrl: "https://llm-proxy.internal/b0-opencode-zen"');
    expect(written).not.toContain("ark:");
    expect(written).not.toContain("my-provider");
    rmSync(agentDir, { recursive: true, force: true });
  });

  test("explicit api + models alias block is schema-valid to omp's models.yml parser", async () => {
    const yaml = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b0-opencode-zen",
          api: "openai-completions",
          models: [
            { id: "zen-completions", api: "openai-completions" },
            { id: "zen-anthropic", api: "anthropic-messages" },
          ],
        },
      ],
    });
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.getProviderBaseUrl("b0-opencode-zen")).toBe(
        "https://llm-proxy.internal/b0-opencode-zen",
      );
      expect(registry.find("b0-opencode-zen", "zen-completions")?.api).toBe("openai-completions");
      expect(registry.find("b0-opencode-zen", "zen-anthropic")?.api).toBe("anthropic-messages");
    });
  });

  test("wide-scope alias block (api: null + wideScopeModelIds) is schema-valid", async () => {
    const yaml = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [{ alias: "b0-openrouter", api: null, wideScopeModelIds: ["openai/gpt-5"] }],
    });
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.getProviderBaseUrl("b0-openrouter")).toBe(
        "https://llm-proxy.internal/b0-openrouter",
      );
    });
  });

  test("api: null with empty wideScopeModelIds is schema-valid", async () => {
    const yaml = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [{ alias: "b0-google", api: null, wideScopeModelIds: [] }],
    });
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.getProviderBaseUrl("b0-google")).toBe("https://llm-proxy.internal/b0-google");
    });
  });

  test("the omp parser rejects an invalid alias block (negative control)", async () => {
    const invalid = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [{ alias: "b0-bad", api: "not-an-api", models: [{ id: "m" }] }],
    });
    await withParsedModelsYaml(invalid, (registry) => {
      expect(registry.getError()).toBeDefined();
    });
  });

  test("a realistic multi-bot alias yaml parses cleanly", async () => {
    const yaml = synthesizeModelsYaml(BASE_YAML, [CUSTOM], undefined, ALIAS_MODE);
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.getProviderBaseUrl("b0-opencode-zen")).toBe(
        "https://llm-proxy.internal/b0-opencode-zen",
      );
      expect(registry.getProviderBaseUrl("b0-openrouter")).toBe(
        "https://llm-proxy.internal/b0-openrouter",
      );
      expect(registry.getProviderBaseUrl("b1-my-custom")).toBe(
        "https://llm-proxy.internal/b1-my-custom",
      );
      expect(registry.find("b0-opencode-zen", "zen-anthropic")?.api).toBe("anthropic-messages");
      expect(registry.find("b1-my-custom", "custom-model")?.api).toBe("openai-completions");
    });
  });

  test("model compat emits deterministic YAML and never leaks upstream metadata", () => {
    const yaml = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b0-opencode-go",
          api: "openai-completions",
          upstreamProvider: "opencode-go",
          upstreamBaseUrl: "https://opencode.ai/zen/go/v1",
          models: [
            {
              id: "deepseek-v4.1-flash",
              api: "openai-completions",
              upstreamProvider: "opencode-go",
              upstreamBaseUrl: "https://opencode.ai/zen/go/v1",
              compat: {
                supportsToolChoice: true,
                supportsStore: false,
                temperature: 0.7,
                maxTokensField: "max_completion_tokens",
                nullable: null,
                efforts: ["low", "high"],
                emptyList: [],
                emptyMap: {},
                reasoningEffortMap: { xhigh: "high", medium: "high" },
                special: 'say "hi"',
              },
            },
          ],
        },
      ],
    });
    expect(yaml).toBe(
      [
        "providers:",
        "  b0-opencode-go:",
        '    baseUrl: "https://llm-proxy.internal/b0-opencode-go"',
        "    api: openai-completions",
        "    auth: oauth",
        "    models:",
        '      - id: "deepseek-v4.1-flash"',
        '        api: "openai-completions"',
        "        preferWebsockets: false",
        "        compat:",
        '          efforts: ["low", "high"]',
        "          emptyList: []",
        "          emptyMap: {}",
        '          maxTokensField: "max_completion_tokens"',
        "          nullable: null",
        "          reasoningEffortMap:",
        '            medium: "high"',
        '            xhigh: "high"',
        '          special: "say \\"hi\\""',
        "          supportsStore: false",
        "          supportsToolChoice: true",
        "          temperature: 0.7",
        "",
      ].join("\n"),
    );
    expect(yaml).not.toContain("upstreamProvider");
    expect(yaml).not.toContain("upstreamBaseUrl");
    expect(yaml).not.toContain("opencode.ai");
  });

  test("empty or all-undefined compat is omitted and existing output is byte-identical", () => {
    const baseAlias = {
      alias: "b0-opencode-zen",
      api: "openai-completions",
      models: [{ id: "zen-completions", api: "openai-completions" }],
    };
    const withoutCompat = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [baseAlias],
    });
    const withEmpty = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b0-opencode-zen",
          api: "openai-completions",
          models: [{ id: "zen-completions", api: "openai-completions", compat: {} }],
        },
      ],
    });
    expect(withEmpty).toBe(withoutCompat);
    const withUndefined = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b0-opencode-zen",
          api: "openai-completions",
          models: [
            {
              id: "zen-completions",
              api: "openai-completions",
              compat: { onlyUndefined: undefined as unknown as boolean },
            },
          ],
        },
      ],
    });
    expect(withUndefined).toBe(withoutCompat);
    const withPartial = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b0-opencode-zen",
          api: "openai-completions",
          models: [
            {
              id: "zen-completions",
              api: "openai-completions",
              compat: {
                supportsStore: false,
                ignored: undefined as unknown as boolean,
                nested: { onlyUndefined: undefined as unknown as string },
              },
            },
          ],
        },
      ],
    });
    expect(withPartial).toContain(
      [
        "        compat:",
        "          nested: {}",
        "          supportsStore: false",
      ].join("\n"),
    );
    expect(withPartial).not.toContain("ignored");
  });

  test("compat strings escape C0 controls, DEL, NEL and YAML line breaks", async () => {
    const tricky = "line\u2028sep\u2029para\u0085nel\u007fdel\u0007bell\u0000nul";
    const yaml = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b1-ctrl",
          api: "openai-completions",
          models: [
            {
              id: "m",
              api: "openai-completions",
              compat: { extraBody: { note: tricky } },
            },
          ],
        },
      ],
    });
    expect(yaml).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/);
    expect(yaml).toContain(
      'note: "line\\u2028sep\\u2029para\\u0085nel\\u007fdel\\u0007bell\\u0000nul"',
    );
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      const compat = registry.find("b1-ctrl", "m")?.compat as
        | { extraBody?: { note?: string } }
        | undefined;
      expect(compat?.extraBody?.note).toBe(tricky);
    });
  });

  test("alias block with compat is schema-valid to omp's models.yml parser", async () => {
    const yaml = capabilityHostsYaml([], {
      host: "llm-proxy.internal",
      aliases: [
        {
          alias: "b0-opencode-go",
          api: "openai-completions",
          models: [
            {
              id: "deepseek-v4.1-flash",
              api: "openai-completions",
              compat: {
                supportsStore: false,
                supportsToolChoice: false,
                supportsForcedToolChoice: false,
                supportsReasoningEffort: true,
                maxTokensField: "max_completion_tokens",
                thinkingFormat: "openai",
                reasoningEffortMap: { medium: "high", xhigh: "high" },
                whenThinking: { supportsToolChoice: false },
              },
            },
          ],
        },
      ],
    });
    await withParsedModelsYaml(yaml, (registry) => {
      expect(registry.getError()).toBeUndefined();
      expect(registry.drainConfigWarnings()).toEqual([]);
      expect(registry.find("b0-opencode-go", "deepseek-v4.1-flash")?.api).toBe("openai-completions");
      expect(registry.getProviderBaseUrl("b0-opencode-go")).toBe(
        "https://llm-proxy.internal/b0-opencode-go",
      );
    });
  });
});

describe("parseRunnerInput — proxyMode alias upstream metadata and compat", () => {
  const aliasesInput = (aliases: unknown) => ({
    capabilityHosts: [],
    proxyMode: { host: "llm-proxy.internal", aliases },
  });

  test("accepts provider/model upstream metadata and model compat", () => {
    const aliases = [
      {
        alias: "b0-opencode-go",
        api: "openai-completions",
        upstreamProvider: "opencode-go",
        upstreamBaseUrl: "https://opencode.ai/zen/go/v1",
        models: [
          {
            id: "deepseek-v4.1-flash",
            api: "openai-completions",
            upstreamProvider: "opencode-go",
            upstreamBaseUrl: "https://opencode.ai/zen/go/v1",
            compat: {
              supportsStore: false,
              supportsToolChoice: false,
              supportsReasoningEffort: true,
              maxTokensField: "max_completion_tokens",
              nullable: null,
              efforts: ["low", "high"],
              emptyList: [],
              reasoningEffortMap: { medium: "high", xhigh: "high" },
              whenThinking: { supportsToolChoice: false },
              nested: { a: { b: { c: "ok" } } },
            },
          },
        ],
      },
      {
        alias: "b0-openrouter",
        api: null,
        wideScopeModelIds: ["openai/gpt-5"],
        upstreamProvider: "openrouter",
        upstreamBaseUrl: "https://openrouter.ai/api/v1",
      },
    ];
    expect(parseRunnerInput(aliasesInput(aliases)).proxyMode).toEqual({
      host: "llm-proxy.internal",
      aliases,
    });
  });

  test("rejects malformed upstream metadata, unknown keys and compat values", () => {
    const validModel = { id: "m" };
    const withCompat = (compat: unknown) => [
      { alias: "b0-x", api: "openai-completions", models: [{ id: "m", compat }] },
    ];
    const withProvider = (extra: Record<string, unknown>) => [
      { alias: "b0-x", api: "openai-completions", models: [validModel], ...extra },
    ];
    const withModel = (extra: Record<string, unknown>) => [
      { alias: "b0-x", api: "openai-completions", models: [{ id: "m", ...extra }] },
    ];
    for (const aliases of [
      withProvider({ upstreamProvider: "" }),
      withProvider({ upstreamProvider: "  " }),
      withProvider({ upstreamProvider: 7 }),
      withProvider({ upstreamBaseUrl: "" }),
      withProvider({ upstreamBaseUrl: "http://opencode.ai/v1" }),
      withProvider({ upstreamBaseUrl: "https://user:pass@opencode.ai/v1" }),
      withProvider({ upstreamBaseUrl: "https://user@opencode.ai/v1" }),
      withProvider({ upstreamBaseUrl: "not a url" }),
      withProvider({ upstreamBaseUrl: 7 }),
      withProvider({ apiKeys: ["x"] }),
      withModel({ upstreamProvider: "" }),
      withModel({ upstreamBaseUrl: "ftp://example.com/v1" }),
      withModel({ api_keys: ["x"] }),
      withCompat(null),
      withCompat([]),
      withCompat("yes"),
      withCompat(7),
      withCompat({ "": true }),
      withCompat({ constructor: true }),
      withCompat({ prototype: true }),
      withCompat(JSON.parse('{"__proto__":{"polluted":true}}')),
      withCompat({ flag: undefined }),
      withCompat({ fn: () => true }),
      withCompat({ count: Number.POSITIVE_INFINITY }),
      withCompat({ count: Number.NaN }),
      withCompat({ list: [1] }),
      withCompat({ list: ["ok", null] }),
      withCompat({ list: [["nested"]] }),
      withCompat({ nested: { a: { b: { c: { d: "too deep" } } } } }),
    ]) {
      expect(() => parseRunnerInput(aliasesInput(aliases))).toThrow(
        /^input JSON field `proxyMode\.aliases`/,
      );
    }
  });
});
