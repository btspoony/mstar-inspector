/**
 * why: The one-shot seat-failover probe: it must NAME the gate that drops a
 * candidate, per gate, instead of inferring one from a failure message.
 *
 * The three gates are the runtime's own, in the runtime's order
 * (packages/runner/node_modules/@oh-my-pi/pi-coding-agent/src/session/turn-recovery.ts
 * `#findKeyedRetryFallback`): registry resolution → configured credential →
 * context fit. A probe that stops distinguishing them would name the wrong
 * seam, so every case below pins BOTH the verdict and the evidence the verdict
 * used.
 */
import { describe, expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { CapabilityHost, CustomProviderDeclaration } from "../../packages/shared/src/runtime";
import type { PoolManifest } from "../../packages/shared/src/pool-manifest";
import { writePerReviewModelsYaml } from "../../packages/runner/src/models-synthesis";
import { createInMemoryAuthStorage } from "../../packages/runner/src/runner";
import { parseModelSelectors } from "../../packages/runner/src/runtime-omp";
import { walkSeatGates, type ProbeSelectorVerdict } from "../../packages/runner/src/seat-failover-probe";

/**
 * why: The probe composition lives HERE, not in the runner: it builds a
 * throwaway `agentDir`, seeds the in-memory pool with the SAME
 * `{type:"api_key", source:"login"}` rows the runner loads, and resolves every
 * selector through `walkSeatGates` — the runtime's own gate walk.
 */
async function probeSeatFailover(input: {
  chain: string;
  capabilityHosts: readonly CapabilityHost[];
  customProviders?: readonly CustomProviderDeclaration[];
  pool: Record<string, readonly string[]>;
  retryContextTokens: number;
  poolManifest?: PoolManifest;
}): Promise<{ selectors: ProbeSelectorVerdict[]; droppedCandidate: ProbeSelectorVerdict | null }> {
  const chain = parseModelSelectors(input.chain);
  const agentDir = await writePerReviewModelsYaml(input.capabilityHosts, input.customProviders ?? []);
  try {
    const authStorage = await createInMemoryAuthStorage();
    try {
      for (const [providerId, keys] of Object.entries(input.pool)) {
        await authStorage.credentials.set(
          providerId,
          keys.map((key) => ({ type: "api_key" as const, key, source: "login" as const })),
        );
      }
      const registry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
      const selectors = walkSeatGates({
        registry,
        chain,
        retryContextTokens: input.retryContextTokens,
        ...(input.poolManifest === undefined ? {} : { poolManifest: input.poolManifest }),
      });
      return { selectors, droppedCandidate: selectors.find((verdict) => verdict.gate !== "eligible") ?? null };
    } finally {
      authStorage.close();
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

const HOSTS = [
  {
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
        contextWindow: 1_024_000,
        maxTokens: 65_536,
      },
    ],
  },
] as const;

const DECL = {
  provider_id: "my-gateway",
  base_url: "https://gateway.example.invalid/v1",
  api: "openai-completions" as const,
  model_ids: ["model-a", "model-b"],
};

const FAKE_KEY = "sk-probe-fake-0000";

describe("seat failover probe — the three gates stay distinguishable", () => {
  test("G1 registry: a selector no provider serves is dropped AT THE REGISTRY", async () => {
    const report = await probeSeatFailover({
      chain: "my-gateway/model-a, nowhere-provider/ghost-model",
      capabilityHosts: HOSTS,
      customProviders: [DECL],
      pool: { "my-gateway": [FAKE_KEY] },
      retryContextTokens: 50_000,
    });
    const ghost = report.selectors[1]!;
    expect(ghost.gate).toBe("registry");
    expect(ghost.registry.resolved).toBe(false);
    expect(ghost.registry.metadata).toBeNull();
    expect(ghost.context.fits).toBeNull();
    expect(report.droppedCandidate?.selector).toBe("nowhere-provider/ghost-model");
  });

  test("G3 pool key: a resolved model no transported pool covers is dropped AT THE POOL", async () => {
    const report = await probeSeatFailover({
      chain: "my-gateway/model-a",
      capabilityHosts: HOSTS,
      customProviders: [DECL],
      pool: {},
      retryContextTokens: 50_000,
    });
    const verdict = report.selectors[0]!;
    expect(verdict.gate).toBe("pool_key");
    expect(verdict.registry.resolved).toBe(true);
    expect(verdict.registry.metadata?.id).toBe("model-a");
    expect(verdict.poolKey.configured).toBe(false);
    expect(verdict.context.fits).toBe(true);
  });

  test("G2 context: a resolved, keyed model whose stated window cannot hold the retry context is dropped AT CONTEXT", async () => {
    const report = await probeSeatFailover({
      chain: "my-gateway/model-a",
      capabilityHosts: HOSTS,
      customProviders: [
        {
          ...DECL,
          model_ids: ["model-a"],
          models_meta: { "model-a": { contextWindow: 1_000, maxTokens: 128 } },
        },
      ],
      pool: { "my-gateway": [FAKE_KEY] },
      retryContextTokens: 50_000,
    });
    const verdict = report.selectors[0]!;
    expect(verdict.gate).toBe("context");
    expect(verdict.context.contextWindow).toBe(1_000);
    expect(verdict.context.retryContextTokens).toBe(50_000);
    expect(verdict.context.fitBudget).toBeLessThan(50_000);
    expect(verdict.poolKey.configured).toBe(true);
  });

  test("eligible: resolved, keyed and fitting — and missing metadata alone does NOT drop", async () => {
    const report = await probeSeatFailover({
      chain: "my-gateway/model-b",
      capabilityHosts: HOSTS,
      customProviders: [DECL],
      pool: { "my-gateway": [FAKE_KEY] },
      retryContextTokens: 50_000,
    });
    const verdict = report.selectors[0]!;
    expect(verdict.gate).toBe("eligible");
    expect(verdict.registry.resolved).toBe(true);
    expect(verdict.poolKey.configured).toBe(true);
    expect(verdict.context.fits).toBe(true);
    expect(report.droppedCandidate).toBeNull();
  });

  test("poolManifest configured false drops a registry-keyed provider at pool_key", async () => {
    const report = await probeSeatFailover({
      chain: "my-gateway/model-a",
      capabilityHosts: HOSTS,
      customProviders: [DECL],
      pool: { "my-gateway": [FAKE_KEY] },
      retryContextTokens: 50_000,
      poolManifest: { providers: [{ provider: "my-gateway", configured: false }] },
    });
    const verdict = report.selectors[0]!;
    expect(verdict.gate).toBe("pool_key");
    expect(verdict.poolKey.configured).toBe(false);
  });

  test("poolManifest configured true keeps a provider with no registry auth eligible or at context", async () => {
    const report = await probeSeatFailover({
      chain: "my-gateway/model-a",
      capabilityHosts: HOSTS,
      customProviders: [DECL],
      pool: {},
      retryContextTokens: 50_000,
      poolManifest: { providers: [{ provider: "my-gateway", configured: true }] },
    });
    const verdict = report.selectors[0]!;
    expect(verdict.gate).toBe("eligible");
    expect(verdict.poolKey.configured).toBe(true);

    const oversized = await probeSeatFailover({
      chain: "my-gateway/model-a",
      capabilityHosts: HOSTS,
      customProviders: [
        { ...DECL, model_ids: ["model-a"], models_meta: { "model-a": { contextWindow: 1_000, maxTokens: 128 } } },
      ],
      pool: {},
      retryContextTokens: 50_000,
      poolManifest: { providers: [{ provider: "my-gateway", configured: true }] },
    });
    const contextVerdict = oversized.selectors[0]!;
    expect(contextVerdict.gate).toBe("context");
    expect(contextVerdict.poolKey.configured).toBe(true);
  });

  test("the three gates are INDEPENDENT: only the deciding evidence differs between them", async () => {
    const base = {
      chain: "my-gateway/model-a",
      capabilityHosts: HOSTS,
      retryContextTokens: 50_000,
    };
    const missing = await probeSeatFailover({ ...base, customProviders: [], pool: {} });
    const unkeyed = await probeSeatFailover({ ...base, customProviders: [DECL], pool: {} });
    const oversized = await probeSeatFailover({
      ...base,
      customProviders: [
        { ...DECL, model_ids: ["model-a"], models_meta: { "model-a": { contextWindow: 1_000, maxTokens: 128 } } },
      ],
      pool: { "my-gateway": [FAKE_KEY] },
    });
    const ok = await probeSeatFailover({ ...base, customProviders: [DECL], pool: { "my-gateway": [FAKE_KEY] } });

    expect([missing.selectors[0]!.gate, unkeyed.selectors[0]!.gate, oversized.selectors[0]!.gate, ok.selectors[0]!.gate]).toEqual([
      "registry",
      "pool_key",
      "context",
      "eligible",
    ]);
    expect([missing.selectors[0]!.registry.resolved, unkeyed.selectors[0]!.registry.resolved]).toEqual([false, true]);
    expect(missing.selectors[0]!.context.fits).toBeNull();
    expect(unkeyed.selectors[0]!.context.fits).toBe(true);
    expect(oversized.selectors[0]!.context.fits).toBe(false);
    expect(ok.selectors[0]!.context.fits).toBe(true);
    expect([unkeyed.selectors[0]!.poolKey.configured, oversized.selectors[0]!.poolKey.configured]).toEqual([false, true]);
    expect([oversized.selectors[0]!.context.fits, ok.selectors[0]!.context.fits]).toEqual([false, true]);
  });
});
