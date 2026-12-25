
import { describe, expect, test } from "bun:test";
import type { D1Database, DurableObjectStorage } from "@cloudflare/workers-types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewJobPayload } from "../../src/contracts/review-job";
import {
  createAppConfigStore,
  type CustomProviderConsumerConfig,
} from "../../src/dashboard/app-config-store";
import {
  LLM_PROXY_ENABLED_KEY,
  LLM_PROXY_POLICY_KEY,
} from "../../src/dashboard/runtime-config-store";
import { LLM_PROXY_HOST } from "../../packages/shared/src/provider-auth";
import {
  DEFAULT_LLM_PROXY_POLICY,
  type LlmProxyPolicy,
} from "../../packages/shared/src/llm-proxy-policy";
import { buildPoolManifest } from "../../packages/shared/src/pool-manifest";
import type { LlmProxyDeps } from "../../src/worker/llm-proxy";
import {
  capabilityHostsYaml,
  synthesizeModelsYaml,
  type ModelsProxyMode,
} from "../../packages/runner/src/models-synthesis";
import { enrichProxyAliasesCompat } from "../../packages/runner/src/alias-compat";
import { createInMemoryAuthStorage } from "../../packages/runner/src/runner";
import type { CustomProviderDeclaration } from "../../packages/shared/src/runtime";
import type { ProvisionOutcome, ReviewSandbox } from "../../src/pipeline/sandbox";
import type { PaidLaunch } from "../../src/pipeline/review-attempt";
import type { AttemptRef, ProcessDeps } from "../../src/pipeline/review-attempt-execution";
import type { D1Like, D1StatementLike } from "../../src/store/types";
import { idemKey } from "../../src/contracts/idem";
import { decodeCredentialPayloadWithMode } from "../../packages/shared/src/credential-payload";
import { gitTransportEnv } from "../../src/pipeline/gitops";
import {
  hashCapabilityToken,
  type CapabilityRecord,
  type FallbackPlan,
} from "../../packages/shared/src/capability-token";
import { TEST_APP_ID, TEST_KEY, createSeededTestD1 } from "../helpers/consumer-fixtures";
import { createMigratedTestD1, syncSplitPair, type TestD1 } from "../store/helpers";

import "../helpers/cloudflare-workers-mock";

// why: the Workers mock must be installed before the pipeline module graph is
// evaluated; static imports of review-attempt and llm-proxy would be hoisted
// ahead of it (llm-proxy extends cloudflare:workers' WorkerEntrypoint).
const {
  ConfigUnresolvedError,
  buildAliasPlan,
  buildFallbackPlan,
  claimReviewAttempt,
  launchReviewRunner,
  openGateSecrets,
  prepareReviewAttempt,
  reviewIdForPayload,
  runnerProviderConfigJson,
} = await import("../../src/pipeline/review-attempt");
const {
  configBindingState,
  launchReviewAttempt,
  measureProviderConfig,
  resolveUnchargedDecision,
  WorkflowInputConfigChangedError,
} = await import("../../src/pipeline/review-attempt-execution");
const { readInputAdmission, recordInputAdmission, reserveAttemptHandoff, deliveryKeyOf } = await import(
  "../../src/store/review-route-store"
);
const { sha256Hex } = await import("../../src/pipeline/review-threads");
const { handleLlmProxyRequest, LLM_PROXY_CALLS_KEY, LLM_PROXY_RECORD_KEY } = await import(
  "../../src/worker/llm-proxy"
);
const { observeSandbox } = await import("../../src/pipeline/sandbox-observer");

const ATTEMPT = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const FALLBACK_PLAN: FallbackPlan = {
  attemptId: ATTEMPT,
  workspaceId: "default",
  appId: "app-fixture",
  configDigest: "digest-fixture",
  bots: [
    {
      botId: "bot-1",
      position: 1,
      scope: "own",
      workspaceId: "default",
      source: "byok",
      multiplier: 1,
      modelChain: "opencode/deepseek-v4.1-flash, google/gemini-2.5-flash",
      modelOverrides: {
        "code-reviewer": "opencode/deepseek-v4.1-flash",
        "mstar-review-seat": "opencode/deepseek-v4.1-flash",
      },
      customProviders: [],
      keyIds: { opencode: ["key-id-1"], gemini: ["key-id-2"] },
      sandboxImageId: "omp",
    },
    {
      botId: "bot-2",
      position: 2,
      scope: "shared",
      workspaceId: "provider",
      source: "shared",
      multiplier: 10,
      modelChain: "my-custom/custom-model",
      modelOverrides: { "code-reviewer": "my-custom/custom-model" },
      customProviders: [
        {
          provider_id: "my-custom",
          base_url: "https://api.example.com/v1",
          api: "openai-completions",
          model_ids: ["custom-model"],
          models_meta: {
            "custom-model": {
              name: "Custom Model",
              reasoning: true,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 8192,
            },
          },
        },
      ],
      keyIds: { "my-custom": ["key-id-3"] },
      sandboxImageId: "omp",
    },
  ],
};
const SHA = "b".repeat(40);
const CA_CERT_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const BUILTIN_FIXTURE_KEY = "sk-fixture-builtin-key-0001";
const CUSTOM_FIXTURE_KEY = "sk-fixture-custom-key-0002";

const PAYLOAD = {
  installation_id: 123,
  owner: "acme",
  repo: "widgets",
  pr_number: 42,
  head_sha: SHA,
  botRef: { appId: "app-fixture", botId: "app-fixture" },
} as unknown as ReviewJobPayload;

const GRANT = {
  token: "ghs_sandbox_read",
  permissions: { contents: "read", metadata: "read", pull_requests: "read" },
  repositorySelection: "selected",
  repositoryNames: ["widgets"],
};

const CUSTOM_PROVIDER: CustomProviderConsumerConfig = {
  provider_id: "my-provider",
  base_url: "https://api.example.com/v1",
  api: "openai-completions",
  model_ids: ["my-model-1"],
  api_keys: [CUSTOM_FIXTURE_KEY],
};

type WarnEntry = { fields: Record<string, unknown>; message: string | undefined };

type BuiltinProxyProviderJson =
  | { id: string; api: string; models: Array<{ id: string; api: string }> }
  | { id: string; wideScope: true; modelIds: string[] };

type ProxyModeJson = { host: string; builtinProviders?: BuiltinProxyProviderJson[] };

function explicitModels(
  provider: BuiltinProxyProviderJson | undefined,
): Array<{ id: string; api: string }> | undefined {
  return provider !== undefined && "models" in provider ? provider.models : undefined;
}

function log(warns: WarnEntry[] = []) {
  return {
    info: () => {},
    warn: (fields: Record<string, unknown>, message?: string) => {
      warns.push({ fields, message });
    },
  };
}

function progress() {
  return {
    failureStage: "pipeline" as const,
    secretValues: [] as string[],
    runnerStartedAt: undefined,
    runnerReturned: false,
  };
}

function enableLlmProxy(db: TestD1): void {
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, '1', ?, 'fixture')",
    )
    .run(LLM_PROXY_ENABLED_KEY, new Date().toISOString());
}

function setLlmProxyPolicy(db: TestD1, policy: LlmProxyPolicy): void {
  db.raw
    .prepare(
      "INSERT INTO review_runtime_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'fixture')",
    )
    .run(LLM_PROXY_POLICY_KEY, JSON.stringify(policy), new Date().toISOString());
}

type CapturedPaidOpts = {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  deadlineEpochMs?: number;
};

type CapturedProvisionOpts = { deadlineEpochMs: number; llmProxy?: { host: string } };

type SandboxState = {
  provisionOpts?: CapturedProvisionOpts;
  writtenInput?: string;
  paidOpts?: CapturedPaidOpts;
  runCalls: Array<{ command: string; opts?: unknown }>;
  armed: CapabilityRecord[];
};

type LaunchSandbox = { events: string[]; state: SandboxState };

function sandboxDouble(options: { arm?: boolean; provisionOutcome?: ProvisionOutcome } = {}) {
  const events: string[] = [];
  const state: SandboxState = { runCalls: [], armed: [] };
  const sandbox = {
    events,
    state,
    async provision(_marker: string, opts: CapturedProvisionOpts): Promise<ProvisionOutcome> {
      events.push("provision");
      state.provisionOpts = opts;
      return options.provisionOutcome ?? { kind: "provisioned" };
    },
    async runCommand(command: string, opts?: unknown) {
      events.push(`run:${command.includes("rev-parse") ? "rev-parse" : "other"}`);
      state.runCalls.push({ command, opts });
      return command.includes("rev-parse")
        ? { stdout: `${SHA}\n`, stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 };
    },
    async runMarked() {
      return { kind: "ran" as const, stdout: "", stderr: "", exitCode: 0 };
    },
    async writeFile(_marker: string, _path: string, content: Uint8Array) {
      events.push("write");
      state.writtenInput = new TextDecoder().decode(content);
      return { kind: "written" as const };
    },
    async runDetached(_marker: string, _command: string, opts: CapturedPaidOpts) {
      events.push("exec");
      state.paidOpts = opts;
      return { kind: "started" as const, pid: 1234 };
    },
    async takeRun() {
      return { kind: "absent" as const };
    },
    async destroyMarked() {
      return "unknown" as const;
    },
    async destroy() {},
    ...(options.arm === false
      ? {}
      : {
          async armLlmProxy(record: CapabilityRecord) {
            events.push("arm");
            state.armed.push(record);
          },
        }),
  };
  return sandbox;
}

function prepareInput(db: TestD1, sandbox: LaunchSandbox) {
  return {
    payload: PAYLOAD,
    deps: {
      env: { SANDBOX: {}, DB: db },
      getSandbox: async () => sandbox as unknown as ReviewSandbox,
    },
    commenter: { getInstallationToken: async () => GRANT as never },
    attemptId: ATTEMPT,
    identity: null,
    sandbox: sandbox as unknown as ReviewSandbox,
    onSandbox: () => {},
    progress: progress(),
    runnerCutoffMs: Date.now() + 120_000,
  };
}

type LaunchOverrides = {
  fields?: Record<string, unknown>;
  botId?: string;
  customProviders?: CustomProviderConsumerConfig[];
  appCfg?: { keys: Record<string, string[]>; modelChain: string | null };
  log?: { info: () => void; warn: (fields: Record<string, unknown>, message?: string) => void };
  llmProxy?: { enabled: boolean; policy: LlmProxyPolicy };
  modelOverrides?: Record<string, string>;
  reviewId?: string;
  deploymentMode?: "saas" | "self-hosted";
  usageWorkspaceId?: string;
  fallback?: {
    plan: FallbackPlan;
    reviewId: string;
    deploymentMode: "saas" | "self-hosted";
  };
};

function launchInput(sandbox: LaunchSandbox, db: TestD1, overrides: LaunchOverrides = {}) {
  const { log: overrideLog, ...inputOverrides } = overrides;
  return {
    deps: { log: overrideLog ?? log(), env: { DB: db, DASHBOARD_ENCRYPTION_KEY: TEST_KEY } },
    deadlineMs: Date.now() + 600_000,
    sandbox: sandbox as unknown as ReviewSandbox,
    headSha: SHA,
    token: "ghs_sandbox_read",
    level: "default" as const,
    appCfg: overrides.appCfg ?? {
      keys: { opencode: [BUILTIN_FIXTURE_KEY] },
      modelChain: "opencode/deepseek-v4.1-flash",
    },
    fields: { app_id: "app-fixture" },
    botId: "app-fixture",
    reconFacts: [],
    modelOverrides: undefined,
    customProviders: [CUSTOM_PROVIDER],
    recheckInput: undefined,
    recheckAssignmentMaxBytes: undefined,
    prContext: undefined,
    runnerAnchor: {
      kind: "allocated" as const,
      requestedBudgetMs: 600_000,
      effectiveBudgetMs: 600_000,
      execDeadlineMs: Date.now() + 600_000,
      limitedBy: "tier-ceiling" as const,
    },
    observedChangedLines: null,
    progress: progress(),
    attemptId: ATTEMPT,
    identity: null,
    ...inputOverrides,
  };
}

async function claimedDb(withProxy: boolean): Promise<TestD1> {
  const db = createMigratedTestD1();
  if (withProxy) enableLlmProxy(db);
  expect(await claimReviewAttempt(db, ATTEMPT, Date.now(), null)).toBe("claimed");
  return db;
}

describe("prepareReviewAttempt — LLM proxy flag gates provisioning", () => {
  test("flag off: provision opts carry no llmProxy key and the snapshot is disabled", async () => {
    const db = createMigratedTestD1();
    const sandbox = sandboxDouble();
    const prepared = await prepareReviewAttempt(prepareInput(db, sandbox));

    expect(prepared.llmProxy).toEqual({ enabled: false, policy: DEFAULT_LLM_PROXY_POLICY });
    expect(sandbox.state.provisionOpts).toBeDefined();
    expect(sandbox.state.provisionOpts).not.toHaveProperty("llmProxy");
    const cloneEnv = (sandbox.state.runCalls[0]?.opts as { env?: Record<string, string> } | undefined)?.env;
    expect(cloneEnv).toEqual(gitTransportEnv(GRANT.token));
    expect(cloneEnv?.GIT_SSL_CAINFO).toBeUndefined();
    expect(cloneEnv?.SSL_CERT_FILE).toBeUndefined();
  });

  test("flag on: provision opts carry llmProxy { host: llm-proxy.internal } matching the snapshot", async () => {
    const db = createMigratedTestD1();
    enableLlmProxy(db);
    const sandbox = sandboxDouble();
    const prepared = await prepareReviewAttempt(prepareInput(db, sandbox));

    expect(prepared.llmProxy).toEqual({ enabled: true, policy: DEFAULT_LLM_PROXY_POLICY });
    expect(sandbox.state.provisionOpts?.llmProxy).toEqual({ host: "llm-proxy.internal" });
    const cloneEnv = (sandbox.state.runCalls[0]?.opts as { env?: Record<string, string> } | undefined)?.env;
    expect(cloneEnv).toEqual(gitTransportEnv(GRANT.token, { caInfo: CA_CERT_PATH }));
    expect(cloneEnv?.GIT_SSL_CAINFO).toBe(CA_CERT_PATH);
    expect(cloneEnv?.SSL_CERT_FILE).toBeUndefined();
  });

  test("a misconfigured proxy_intercept_failed names the outbound intercept", async () => {
    const db = createMigratedTestD1();
    enableLlmProxy(db);
    const sandbox = sandboxDouble({
      provisionOutcome: { kind: "misconfigured", reason: "proxy_intercept_failed" },
    });

    const error = await prepareReviewAttempt(prepareInput(db, sandbox)).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ConfigUnresolvedError);
    expect((error as Error).message).toContain("outbound intercept");
    expect((error as Error).message).toContain("nothing was started");
  });
});

describe("launchReviewRunner — LLM proxy flag off", () => {
  test("direct-key pools, no proxy env, no arm, real custom baseUrl, sealed fixture keys", async () => {
    const db = await claimedDb(false);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(launchInput(sandbox, db))) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(sandbox.events).not.toContain("arm");
    expect(sandbox.state.armed).toEqual([]);
    const paidOpts = sandbox.state.paidOpts;
    expect(paidOpts).toBeDefined();
    expect(paidOpts?.env?.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(paidOpts?.env?.GIT_SSL_CAINFO).toBeUndefined();
    expect(paidOpts?.env?.SSL_CERT_FILE).toBeUndefined();
    expect(paidOpts?.env?.OMP_REVIEW_MODEL).toBe("opencode-zen/deepseek-v4.1-flash");

    const decoded = decodeCredentialPayloadWithMode(paidOpts?.stdin ?? "");
    expect(decoded.capability).toBe(false);
    expect(decoded.pools).toEqual({
      "opencode-zen": [BUILTIN_FIXTURE_KEY],
      "my-provider": [CUSTOM_FIXTURE_KEY],
    });

    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: unknown;
      poolManifest?: unknown;
      customProviders?: Array<{ base_url: string }>;
    };
    expect(runtimeInput.proxyMode).toBeUndefined();
    expect(runtimeInput.poolManifest).toBeUndefined();
    expect(runtimeInput.customProviders?.[0]?.base_url).toBe("https://api.example.com/v1");

    const secrets = await openGateSecrets(TEST_KEY, ATTEMPT, launched.gateSecretsEnc);
    expect(secrets).toContain(BUILTIN_FIXTURE_KEY);
    expect(secrets).toContain(CUSTOM_FIXTURE_KEY);
  });

  test("uses a passed snapshot: enabled true routes through the proxy even when the DB flag is 0", async () => {
    const db = await claimedDb(true);
    db.raw
      .prepare("UPDATE review_runtime_settings SET value = '0' WHERE key = ?")
      .run(LLM_PROXY_ENABLED_KEY);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        llmProxy: { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY },
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(sandbox.events).toContain("arm");
    expect(
      decodeCredentialPayloadWithMode(sandbox.state.paidOpts?.stdin ?? "").capability,
    ).toBe(true);
  });

  test("uses a passed snapshot: enabled false routes direct even when the DB flag is 1", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        llmProxy: { enabled: false, policy: DEFAULT_LLM_PROXY_POLICY },
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(sandbox.events).not.toContain("arm");
    const decoded = decodeCredentialPayloadWithMode(sandbox.state.paidOpts?.stdin ?? "");
    expect(decoded.capability).toBe(false);
    expect(decoded.pools["opencode-zen"]).toEqual([BUILTIN_FIXTURE_KEY]);
  });
});

describe("launchReviewRunner — LLM proxy flag on", () => {
  test("arms the proxy before exec with a capability record matching the token digest", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(launchInput(sandbox, db))) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const armIndex = sandbox.events.indexOf("arm");
    const execIndex = sandbox.events.indexOf("exec");
    expect(armIndex).toBeGreaterThanOrEqual(0);
    expect(armIndex).toBeLessThan(execIndex);
    expect(sandbox.state.armed).toHaveLength(1);

    const paidOpts = sandbox.state.paidOpts;
    expect(paidOpts?.env?.NODE_EXTRA_CA_CERTS).toBe(CA_CERT_PATH);
    expect(paidOpts?.env?.GIT_SSL_CAINFO).toBe(CA_CERT_PATH);
    expect(paidOpts?.env?.SSL_CERT_FILE).toBe(CA_CERT_PATH);
    expect(paidOpts?.env?.OMP_REVIEW_MODEL).toBe("opencode-zen/deepseek-v4.1-flash");
    expect(paidOpts?.env?.OPENCODE_API_KEY).toBeUndefined();
    expect(paidOpts?.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(paidOpts?.env?.OPENAI_API_KEY).toBeUndefined();
    expect(paidOpts?.env?.GOOGLE_API_KEY).toBeUndefined();
    expect(paidOpts?.env?.GEMINI_API_KEY).toBeUndefined();
    const paidEnvJson = JSON.stringify(paidOpts?.env ?? {});
    expect(paidEnvJson).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(paidEnvJson).not.toContain(CUSTOM_FIXTURE_KEY);

    const stdin = paidOpts?.stdin ?? "";
    expect(stdin).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(stdin).not.toContain(CUSTOM_FIXTURE_KEY);
    const decoded = decodeCredentialPayloadWithMode(stdin);
    expect(decoded.capability).toBe(true);
    expect(Object.keys(decoded.pools).sort()).toEqual(["my-provider", "opencode-zen"]);
    const capabilityToken = decoded.pools["opencode-zen"]?.[0] ?? "";
    expect(capabilityToken).toMatch(/^mstcap_/);
    expect(decoded.pools["my-provider"]).toEqual([capabilityToken]);

    const record = sandbox.state.armed[0]!;
    expect(record.attemptId).toBe(ATTEMPT);
    expect(record.botId).toBe("app-fixture");
    expect(record.tokenDigest).toBe(await hashCapabilityToken(capabilityToken));
    expect(record.expiresAt).toBeGreaterThan(Date.now());
    expect(record.maxCalls).toBe(DEFAULT_LLM_PROXY_POLICY.maxCallsPerAttempt);
    expect(record.policy).toEqual(DEFAULT_LLM_PROXY_POLICY);

    const builtinRecords = record.providers.filter((provider) => provider.runtimeId === "opencode-zen");
    expect(builtinRecords.map((provider) => provider.api).sort()).toEqual([
      "anthropic-messages",
      "openai-completions",
      "openai-responses",
      "typesafe",
    ]);
    for (const provider of builtinRecords) {
      expect(provider.id).toBe("opencode-zen");
      expect(provider.custom).toBe(false);
      expect(provider.baseUrl).toMatch(/^https:\/\/opencode\.ai\//);
      expect(provider.models.length).toBeGreaterThan(0);
    }
    expect(record.providers.find((provider) => provider.custom)).toEqual({
      id: "my-provider",
      runtimeId: "my-provider",
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      models: ["my-model-1"],
      custom: true,
    });
    expect(record.models).toContain("my-model-1");
    expect(new Set(record.models).size).toBe(record.models.length);

    const runtimeInputText = sandbox.state.writtenInput ?? "";
    expect(runtimeInputText).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(runtimeInputText).not.toContain(CUSTOM_FIXTURE_KEY);
    expect(runtimeInputText).not.toContain("https://api.example.com/v1");
    const runtimeInput = JSON.parse(runtimeInputText) as {
      capabilityHosts: unknown[];
      proxyMode?: ProxyModeJson;
      poolManifest?: unknown;
      customProviders?: Array<{ provider_id: string; base_url: string }>;
    };
    expect(runtimeInput.capabilityHosts).toEqual([]);
    expect(runtimeInput.proxyMode?.host).toBe("llm-proxy.internal");
    expect(runtimeInput.poolManifest).toEqual(
      buildPoolManifest(["opencode-zen", "my-provider"]),
    );
    const builtinProviders = runtimeInput.proxyMode?.builtinProviders ?? [];
    expect(builtinProviders).toHaveLength(1);
    const opencodeProvider = builtinProviders[0];
    expect(opencodeProvider?.id).toBe("opencode-zen");
    expect(opencodeProvider).not.toHaveProperty("wideScope");
    expect(opencodeProvider).toHaveProperty("api", "openai-completions");
    const opencodeModels = explicitModels(opencodeProvider) ?? [];
    expect([...new Set(opencodeModels.map((model) => model.api))].sort()).toEqual([
      "anthropic-messages",
      "openai-completions",
      "openai-responses",
      "typesafe",
    ]);
    expect(new Set(opencodeModels.map((model) => model.id)).size).toBe(opencodeModels.length);
    expect(runtimeInput.customProviders?.[0]?.base_url).toBe(
      "https://llm-proxy.internal/my-provider",
    );

    const secrets = await openGateSecrets(TEST_KEY, ATTEMPT, launched.gateSecretsEnc);
    expect(secrets).toContain(capabilityToken);
    expect(secrets).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(secrets).not.toContain(CUSTOM_FIXTURE_KEY);
    expect(secrets).not.toContain(CA_CERT_PATH);
    expect(secrets.join("\n")).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(secrets.join("\n")).not.toContain(CUSTOM_FIXTURE_KEY);
    expect(secrets.join("\n")).not.toContain(CA_CERT_PATH);
  });

  test("freezes the stored policy into the capability record and uses its maxCalls", async () => {
    const db = await claimedDb(true);
    const policy: LlmProxyPolicy = {
      ...DEFAULT_LLM_PROXY_POLICY,
      maxCallsPerAttempt: 77,
      maxKeyAttempts: 2,
    };
    setLlmProxyPolicy(db, policy);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(launchInput(sandbox, db))) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const record = sandbox.state.armed[0]!;
    expect(record.policy).toEqual(policy);
    expect(record.maxCalls).toBe(77);
  });

  test("uses the passed policy snapshot instead of re-reading the stored policy", async () => {
    const db = await claimedDb(true);
    const storedPolicy: LlmProxyPolicy = {
      ...DEFAULT_LLM_PROXY_POLICY,
      maxCallsPerAttempt: 77,
      maxKeyAttempts: 2,
    };
    const passedPolicy: LlmProxyPolicy = {
      ...DEFAULT_LLM_PROXY_POLICY,
      maxCallsPerAttempt: 33,
      maxKeyAttempts: 1,
    };
    setLlmProxyPolicy(db, storedPolicy);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        llmProxy: { enabled: true, policy: passedPolicy },
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const record = sandbox.state.armed[0]!;
    expect(record.policy).toEqual(passedPolicy);
    expect(record.maxCalls).toBe(33);
    expect(record.policy).not.toEqual(storedPolicy);
    expect(record.maxCalls).not.toBe(storedPolicy.maxCallsPerAttempt);
  });

  test("flag on excludes azure, copilot and ai-gateway keys from every runner surface", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const warns: WarnEntry[] = [];
    const azureKey = "sk-fixture-azure-legacy-0007";
    const copilotKey = "sk-fixture-copilot-legacy-0008";
    const aiGatewayKey = "sk-fixture-ai-gateway-legacy-0009";
    const legacyKeys = [azureKey, copilotKey, aiGatewayKey];
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        appCfg: {
          keys: {
            opencode: [BUILTIN_FIXTURE_KEY],
            "azure-openai": [azureKey],
            copilot: [copilotKey],
            "ai-gateway": [aiGatewayKey],
          },
          modelChain: "opencode/deepseek-v4.1-flash",
        },
        customProviders: [],
        log: log(warns),
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const paidOpts = sandbox.state.paidOpts;
    const secrets = await openGateSecrets(TEST_KEY, ATTEMPT, launched.gateSecretsEnc);
    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: ModelsProxyMode;
      customProviders?: CustomProviderDeclaration[];
    };
    const modelsYaml = synthesizeModelsYaml(
      capabilityHostsYaml([], runtimeInput.proxyMode),
      runtimeInput.customProviders ?? [],
      undefined,
      runtimeInput.proxyMode,
    );
    const surfaces = [
      paidOpts?.stdin ?? "",
      JSON.stringify(paidOpts?.env ?? {}),
      sandbox.state.writtenInput ?? "",
      secrets.join("\n"),
      modelsYaml,
    ];
    for (const key of legacyKeys) {
      expect(surfaces.some((surface) => surface.includes(key))).toBe(false);
    }
    const record = sandbox.state.armed[0]!;
    expect(record.providers.length).toBeGreaterThan(0);
    expect(record.providers.every((provider) => provider.runtimeId === "opencode-zen")).toBe(true);
    for (const provider of ["azure-openai", "copilot", "ai-gateway"]) {
      expect(
        warns.some(
          (entry) =>
            entry.message === "llm proxy: legacy provider lane unsupported — skipped" &&
            entry.fields.provider === provider,
        ),
      ).toBe(true);
    }
  });

  test("an App whose role override references azure/<model> fails closed with the named rejection", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const error = await launchReviewRunner(
      launchInput(sandbox, db, {
        modelOverrides: { "mstar-review-seat": "azure/gpt-4.1" },
      }),
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConfigUnresolvedError);
    expect((error as Error).message).toBe(
      `attempt ${ATTEMPT}: provider azure is not supported by the LLM proxy (invalid_base_url)`,
    );
    expect(sandbox.events).not.toContain("write");
    expect(sandbox.events).not.toContain("arm");
    expect(sandbox.events).not.toContain("exec");
  });

  test("an App with only an azure key skips the lane with a named warning and no proxy record", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const warns: WarnEntry[] = [];
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        appCfg: {
          keys: { "azure-openai": ["sk-fixture-azure-key-0003"] },
          modelChain: "opencode/deepseek-v4.1-flash",
        },
        customProviders: [],
        log: log(warns),
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const record = sandbox.state.armed[0]!;
    expect(record.providers).toEqual([]);
    expect(record.models).toEqual([]);
    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: ProxyModeJson;
    };
    expect(runtimeInput.proxyMode).toEqual({ host: "llm-proxy.internal", builtinProviders: [] });
    expect(sandbox.state.paidOpts?.stdin).toBeUndefined();
    expect(
      warns.some(
        (entry) =>
          entry.message === "llm proxy: legacy provider lane unsupported — skipped" &&
          entry.fields.provider === "azure-openai" &&
          entry.fields.reason === "invalid_base_url",
      ),
    ).toBe(true);
  });

  test("an App whose chain references azure/<model> fails closed before writing, arming, or executing", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const warns: WarnEntry[] = [];
    const error = await launchReviewRunner(
      launchInput(sandbox, db, {
        appCfg: {
          keys: { "azure-openai": ["sk-fixture-azure-key-0003"] },
          modelChain: "azure/gpt-4.1",
        },
        customProviders: [],
        log: log(warns),
      }),
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConfigUnresolvedError);
    expect((error as Error).message).toBe(
      `attempt ${ATTEMPT}: provider azure is not supported by the LLM proxy (invalid_base_url)`,
    );
    expect(sandbox.events).not.toContain("write");
    expect(sandbox.events).not.toContain("arm");
    expect(sandbox.events).not.toContain("exec");
  });

  test("an App with a google key and google/<model> chain keeps the google lane, builtinProviders, and capability token", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const warns: WarnEntry[] = [];
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        appCfg: {
          keys: { gemini: ["sk-fixture-gemini-key-0004"] },
          modelChain: "google/gemini-2.5-flash",
        },
        customProviders: [],
        log: log(warns),
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(warns).toEqual([]);
    const record = sandbox.state.armed[0]!;
    expect(record.providers).toHaveLength(1);
    expect(record.providers[0]).toMatchObject({
      id: "google",
      runtimeId: "google",
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      custom: false,
    });
    expect(record.providers[0]!.models).toContain("gemini-2.5-flash");
    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: ProxyModeJson;
    };
    expect(runtimeInput.proxyMode?.host).toBe("llm-proxy.internal");
    const builtinProviders = runtimeInput.proxyMode?.builtinProviders ?? [];
    expect(builtinProviders).toHaveLength(1);
    expect(builtinProviders[0]).toMatchObject({ id: "google", api: "google-generative-ai" });
    const googleModels = explicitModels(builtinProviders[0]) ?? [];
    expect(googleModels.length).toBeGreaterThan(0);
    const decoded = decodeCredentialPayloadWithMode(sandbox.state.paidOpts?.stdin ?? "");
    expect(decoded.capability).toBe(true);
    expect(decoded.pools["google"]).toEqual([expect.stringMatching(/^mstcap_/)]);
  });

  test("an App with a github-copilot key skips the lane with credential_envelope_auth", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const warns: WarnEntry[] = [];
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        appCfg: {
          keys: { copilot: ["sk-fixture-copilot-key-0005"] },
          modelChain: "opencode/deepseek-v4.1-flash",
        },
        customProviders: [],
        log: log(warns),
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const record = sandbox.state.armed[0]!;
    expect(record.providers).toEqual([]);
    expect(
      warns.some(
        (entry) =>
          entry.message === "llm proxy: legacy provider lane unsupported — skipped" &&
          entry.fields.provider === "copilot" &&
          entry.fields.reason === "credential_envelope_auth",
      ),
    ).toBe(true);
    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: ProxyModeJson;
    };
    expect(runtimeInput.proxyMode).toEqual({ host: "llm-proxy.internal", builtinProviders: [] });
  });

  test("an observeSandbox-wrapped sandbox forwards armLlmProxy and reaches exec", async () => {
    const db = await claimedDb(true);
    const inner = sandboxDouble();
    const wrapped = observeSandbox(inner as unknown as ReviewSandbox, {
      attemptId: ATTEMPT,
      progress: progress(),
    });

    const launched = (await launchReviewRunner(
      launchInput(wrapped as unknown as LaunchSandbox, db),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(inner.state.armed).toHaveLength(1);
    expect(inner.state.armed[0]!.attemptId).toBe(ATTEMPT);
    const armIndex = inner.events.indexOf("arm");
    const execIndex = inner.events.indexOf("exec");
    expect(armIndex).toBeGreaterThanOrEqual(0);
    expect(armIndex).toBeLessThan(execIndex);
  });

  test("a sandbox without armLlmProxy fails closed and starts no exec", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble({ arm: false });

    await expect(launchReviewRunner(launchInput(sandbox, db))).rejects.toBeInstanceOf(
      ConfigUnresolvedError,
    );
    expect(sandbox.events).not.toContain("exec");
    expect(sandbox.state.paidOpts).toBeUndefined();
  });

  test("a private custom provider base_url fails closed before writing or executing", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();

    await expect(
      launchReviewRunner(
        launchInput(sandbox, db, {
          customProviders: [{ ...CUSTOM_PROVIDER, base_url: "https://127.0.0.1/v1" }],
        }),
      ),
    ).rejects.toBeInstanceOf(ConfigUnresolvedError);
    expect(sandbox.events).not.toContain("write");
    expect(sandbox.events).not.toContain("arm");
    expect(sandbox.events).not.toContain("exec");
  });

  test("a missing or empty botId fails closed before writing or executing", async () => {
    for (const botId of [undefined, ""]) {
      const db = await claimedDb(true);
      const sandbox = sandboxDouble();

      await expect(
        launchReviewRunner(launchInput(sandbox, db, { botId })),
      ).rejects.toBeInstanceOf(ConfigUnresolvedError);
      expect(sandbox.events).not.toContain("write");
      expect(sandbox.events).not.toContain("arm");
      expect(sandbox.events).not.toContain("exec");
    }
  });

  test("relay bot: capability record and proxy key lookup bind to the selected botId, not fields.app_id", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const relayAppId = "app-relay";
    const selectedBotId = "bot-selected";
    const decoyKey = "sk-fixture-relay-decoy-key-0006";
    for (const [id, githubAppId] of [
      [relayAppId, 5150],
      [selectedBotId, 5151],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO github_apps
             (id, github_app_id, name, private_key_enc, webhook_secret_enc, created_by,
              status, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, 'enc', 'enc', 'tester', 'active', NULL, datetime('now'), datetime('now'))`,
        )
        .run(id, githubAppId, id);
    }
    syncSplitPair(db);
    const store = createAppConfigStore(db, TEST_KEY);
    const authorityFor = (botId: string) => ({
      botId,
      workspaceId: "default",
      role: "owner" as const,
    });
    const declaration = {
      provider_id: "my-provider",
      base_url: "https://api.example.com/v1",
      api: "openai-completions" as const,
      model_ids: ["my-model-1"],
    };
    await store.addProviderKey(authorityFor(relayAppId), relayAppId, "opencode", decoyKey);
    await store.upsertCustomProvider(authorityFor(relayAppId), relayAppId, declaration, decoyKey);
    await store.addProviderKey(
      authorityFor(selectedBotId),
      selectedBotId,
      "opencode",
      BUILTIN_FIXTURE_KEY,
    );
    await store.upsertCustomProvider(
      authorityFor(selectedBotId),
      selectedBotId,
      declaration,
      CUSTOM_FIXTURE_KEY,
    );

    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        fields: { app_id: relayAppId },
        botId: selectedBotId,
      }),
    )) as PaidLaunch;
    expect(launched.kind).toBe("launched");
    const record = sandbox.state.armed[0]!;
    expect(record.botId).toBe(selectedBotId);

    const capabilityToken =
      decodeCredentialPayloadWithMode(sandbox.state.paidOpts?.stdin ?? "").pools[
        "opencode-zen"
      ]?.[0] ?? "";
    expect(capabilityToken).toMatch(/^mstcap_/);

    const stored = new Map<string, unknown>([
      [LLM_PROXY_RECORD_KEY, record],
      [LLM_PROXY_CALLS_KEY, 0],
    ]);
    const txn = {
      get: async <T>(key: string) => stored.get(key) as T | undefined,
      put: async (key: string, value: unknown) => {
        stored.set(key, value);
      },
    };
    const storage = {
      get: txn.get,
      put: txn.put,
      transaction: async <T>(closure: (transaction: typeof txn) => Promise<T>): Promise<T> =>
        closure(txn),
    } as unknown as DurableObjectStorage;
    const upstream: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      upstream.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const deps: LlmProxyDeps = {
      storage,
      revoked: false,
      db: db as unknown as D1Database,
      encryptionKey: TEST_KEY,
      fetchImpl,
    };

    const builtinLane = record.providers.find(
      (provider) => provider.runtimeId === "opencode-zen" && provider.api === "anthropic-messages",
    );
    expect(builtinLane).toBeDefined();
    const builtinResponse = await handleLlmProxyRequest(
      new Request(`https://${LLM_PROXY_HOST}/opencode-zen/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${capabilityToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: builtinLane!.models[0],
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      deps,
    );
    expect(builtinResponse.status).toBe(200);
    expect(upstream[0]?.headers.get("x-api-key")).toBe(BUILTIN_FIXTURE_KEY);

    const customResponse = await handleLlmProxyRequest(
      new Request(`https://${LLM_PROXY_HOST}/my-provider/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${capabilityToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "my-model-1",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      deps,
    );
    expect(customResponse.status).toBe(200);
    expect(upstream[1]?.headers.get("authorization")).toBe(`Bearer ${CUSTOM_FIXTURE_KEY}`);
  });
});

describe("launchReviewRunner — alias fallback plan mode", () => {
  const BILLING = {
    reviewId: "review-fixture-1",
    deploymentMode: "saas" as const,
    usageWorkspaceId: "default",
  };

  test("plan mode arms an alias-only capability record and Bot-major selector chains", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        ...BILLING,
        fallback: {
          plan: FALLBACK_PLAN,
          reviewId: "review-fixture-1",
          deploymentMode: "saas",
        },
        llmProxy: { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY },
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(sandbox.events).toContain("arm");
    const record = sandbox.state.armed[0]!;
    expect(record.attemptId).toBe(ATTEMPT);
    expect(record.botId).toBe("app-fixture");
    expect(record.providers).toEqual([]);
    expect(record.workspaceId).toBe("default");
    expect(record.appId).toBe("app-fixture");
    expect(record.reviewId).toBe("review-fixture-1");
    expect(record.level).toBe("default");
    expect(record.deploymentMode).toBe("saas");
    expect(record.configDigest).toBe("digest-fixture");
    expect(record.maxCalls).toBe(DEFAULT_LLM_PROXY_POLICY.maxCallsPerAttempt);
    expect(record.policy).toEqual(DEFAULT_LLM_PROXY_POLICY);
    expect(record.bots).toEqual([
      {
        botId: "bot-1",
        workspaceId: "default",
        scope: "own",
        source: "byok",
        multiplier: 1,
        configDigest: "digest-fixture",
        keyIds: { "opencode-zen": ["key-id-1"], google: ["key-id-2"] },
      },
      {
        botId: "bot-2",
        workspaceId: "provider",
        scope: "shared",
        source: "shared",
        multiplier: 10,
        configDigest: "digest-fixture",
        keyIds: { "my-custom": ["key-id-3"] },
      },
    ]);
    expect(record.aliases?.map((alias) => alias.alias)).toEqual([
      "b0-opencode-zen",
      "b0-google",
      "b1-my-custom",
    ]);
    const opencodeAlias = record.aliases?.find((alias) => alias.alias === "b0-opencode-zen");
    expect(opencodeAlias).toMatchObject({
      alias: "b0-opencode-zen",
      botId: "bot-1",
      providerId: "opencode-zen",
      runtimeId: "opencode-zen",
      custom: false,
      scope: "own",
      source: "byok",
      multiplier: 1,
      configDigest: "digest-fixture",
      workspaceId: "default",
    });
    expect(opencodeAlias?.lanes.length).toBeGreaterThan(0);
    expect(opencodeAlias?.lanes[0]?.baseUrl).toMatch(/^https:\/\/opencode\.ai\//);
    const customAlias = record.aliases?.find((alias) => alias.alias === "b1-my-custom");
    expect(customAlias).toMatchObject({
      alias: "b1-my-custom",
      botId: "bot-2",
      providerId: "my-custom",
      runtimeId: "my-custom",
      custom: true,
      lanes: [{ api: "openai-completions", baseUrl: "https://api.example.com/v1" }],
      models: ["custom-model"],
      scope: "shared",
      source: "shared",
      multiplier: 10,
      configDigest: "digest-fixture",
      workspaceId: "default",
    });
    const expectedModels = [
      ...new Set((record.aliases ?? []).flatMap((alias) => [...alias.models])),
    ];
    expect(record.models).toEqual(expectedModels);
    expect(record.models).toContain("custom-model");

    const paidOpts = sandbox.state.paidOpts;
    expect(paidOpts?.env?.OMP_REVIEW_MODEL).toBe(
      "b0-opencode-zen/deepseek-v4.1-flash,b0-google/gemini-2.5-flash,b1-my-custom/custom-model",
    );
    expect(paidOpts?.env?.NODE_EXTRA_CA_CERTS).toBe(CA_CERT_PATH);
    expect(paidOpts?.env?.GIT_SSL_CAINFO).toBe(CA_CERT_PATH);
    expect(paidOpts?.env?.SSL_CERT_FILE).toBe(CA_CERT_PATH);

    const decoded = decodeCredentialPayloadWithMode(paidOpts?.stdin ?? "");
    expect(decoded.capability).toBe(true);
    expect(Object.keys(decoded.pools).sort()).toEqual([
      "b0-google",
      "b0-opencode-zen",
      "b1-my-custom",
    ]);
    const capabilityToken = decoded.pools["b0-opencode-zen"]?.[0] ?? "";
    expect(capabilityToken).toMatch(/^mstcap_/);
    for (const aliasId of ["b0-google", "b0-opencode-zen", "b1-my-custom"]) {
      expect(decoded.pools[aliasId]).toEqual([capabilityToken]);
    }
    expect(record.tokenDigest).toBe(await hashCapabilityToken(capabilityToken));

    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: {
        host: string;
        aliases?: Array<{
          alias: string;
          api: string | null;
          models?: Array<Record<string, unknown>>;
          wideScopeModelIds?: string[];
          upstreamProvider?: string;
          upstreamBaseUrl?: string;
        }>;
      };
      poolManifest?: unknown;
      customProviders?: unknown;
      modelOverrides?: Record<string, string>;
    };
    expect(runtimeInput.proxyMode?.host).toBe("llm-proxy.internal");
    expect(runtimeInput.proxyMode?.aliases?.map((alias) => alias.alias)).toEqual([
      "b0-opencode-zen",
      "b0-google",
      "b1-my-custom",
    ]);
    expect(runtimeInput.proxyMode?.aliases?.[0]).toMatchObject({
      alias: "b0-opencode-zen",
      upstreamProvider: "opencode-zen",
    });
    expect(runtimeInput.proxyMode?.aliases?.[0]).not.toHaveProperty("upstreamBaseUrl");
    expect(runtimeInput.proxyMode?.aliases?.[1]).toMatchObject({
      alias: "b0-google",
      upstreamProvider: "google",
      upstreamBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    expect(runtimeInput.proxyMode?.aliases?.[2]).toEqual({
      alias: "b1-my-custom",
      api: "openai-completions",
      models: [
        {
          id: "custom-model",
          name: "Custom Model",
          reasoning: true,
          input: ["text"],
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
      upstreamProvider: "my-custom",
      upstreamBaseUrl: "https://api.example.com/v1",
    });
    expect(runtimeInput).not.toHaveProperty("customProviders");
    expect(runtimeInput.poolManifest).toEqual(
      buildPoolManifest(["b0-opencode-zen", "b0-google", "b1-my-custom"]),
    );
    expect(runtimeInput.modelOverrides).toEqual({
      "code-reviewer":
        "b0-opencode-zen/deepseek-v4.1-flash,b1-my-custom/custom-model",
      "mstar-review-seat":
        "b0-opencode-zen/deepseek-v4.1-flash,b1-my-custom/custom-model",
    });
    expect(sandbox.state.writtenInput).not.toContain(CUSTOM_FIXTURE_KEY);
    expect(sandbox.state.writtenInput).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(sandbox.state.writtenInput).not.toContain("api_keys");
  });

  test("buildAliasPlan populates non-secret upstream metadata on builtin, wide-scope and custom aliases", () => {
    const aliasPlan = buildAliasPlan(FALLBACK_PLAN);
    const byAlias = new Map(aliasPlan.aliasProviders.map((provider) => [provider.alias, provider]));
    const zen = byAlias.get("b0-opencode-zen");
    expect(zen?.upstreamProvider).toBe("opencode-zen");
    expect(zen).not.toHaveProperty("upstreamBaseUrl");
    const zenModels = zen?.models ?? [];
    expect(zenModels.length).toBeGreaterThan(0);
    expect(zenModels.find((model) => model.id === "deepseek-v4.1-flash")?.upstreamBaseUrl).toBe(
      "https://opencode.ai/inference/v1",
    );
    for (const model of zenModels) {
      expect(model.upstreamBaseUrl).toMatch(/^https:\/\/opencode\.ai\//);
    }
    const google = byAlias.get("b0-google");
    expect(google?.upstreamProvider).toBe("google");
    expect(google?.upstreamBaseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(google?.models?.every((model) => model.upstreamBaseUrl === undefined)).toBe(true);
    const custom = byAlias.get("b1-my-custom");
    expect(custom?.upstreamProvider).toBe("my-custom");
    expect(custom?.upstreamBaseUrl).toBe("https://api.example.com/v1");

    const widePlan: FallbackPlan = {
      attemptId: ATTEMPT,
      workspaceId: "default",
      appId: "app-fixture",
      configDigest: "digest-fixture",
      bots: [
        {
          botId: "bot-wide",
          position: 1,
          scope: "own",
          workspaceId: "default",
          source: "byok",
          multiplier: 1,
          modelChain: "openrouter/openai/gpt-5",
          modelOverrides: {},
          customProviders: [],
          keyIds: { openrouter: ["key-id-wide"] },
          sandboxImageId: "omp",
        },
      ],
    };
    const wide = buildAliasPlan(widePlan).aliasProviders[0];
    expect(wide?.alias).toBe("b0-openrouter");
    expect(wide?.api).toBeNull();
    expect(wide?.models).toBeUndefined();
    expect(wide?.wideScopeModelIds).toContain("openai/gpt-5");
    expect(wide?.upstreamProvider).toBe("openrouter");
    expect(wide?.upstreamBaseUrl).toBe("https://openrouter.ai/api/v1");

    const serialized = JSON.stringify(aliasPlan.aliasProviders);
    expect(serialized).not.toContain("api_keys");
    expect(serialized).not.toContain("key-id-");
    expect(serialized).not.toContain(BUILTIN_FIXTURE_KEY);
    expect(serialized).not.toContain(CUSTOM_FIXTURE_KEY);
  });

  test("buildAliasPlan strips query and fragment sentinels from custom upstreamBaseUrl", async () => {
    const querySentinel = "SYNTHETIC_QUERY_SENTINEL";
    const fragmentSentinel = "frag-sentinel";
    const sentinelBaseUrl = `https://api.example.com/v1?token=${querySentinel}#${fragmentSentinel}`;
    const plan: FallbackPlan = {
      ...FALLBACK_PLAN,
      bots: [
        FALLBACK_PLAN.bots[0]!,
        {
          ...FALLBACK_PLAN.bots[1]!,
          customProviders: [
            { ...FALLBACK_PLAN.bots[1]!.customProviders[0]!, base_url: sentinelBaseUrl },
          ],
        },
      ],
    };
    const aliasPlan = buildAliasPlan(plan);
    const custom = aliasPlan.aliasProviders.find((provider) => provider.alias === "b1-my-custom");
    expect(custom?.upstreamBaseUrl).toBe("https://api.example.com/v1");
    const serialized = JSON.stringify(aliasPlan.aliasProviders);
    expect(serialized).not.toContain(querySentinel);
    expect(serialized).not.toContain(fragmentSentinel);

    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        ...BILLING,
        fallback: { plan, reviewId: "review-fixture-1", deploymentMode: "saas" },
        llmProxy: { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY },
      }),
    )) as PaidLaunch;
    expect(launched.kind).toBe("launched");
    const writtenInput = sandbox.state.writtenInput ?? "";
    expect(writtenInput).not.toContain(querySentinel);
    expect(writtenInput).not.toContain(fragmentSentinel);
    const runtimeInput = JSON.parse(writtenInput) as {
      proxyMode?: { aliases?: Array<{ alias: string; upstreamBaseUrl?: string }> };
    };
    expect(
      runtimeInput.proxyMode?.aliases?.find((alias) => alias.alias === "b1-my-custom")
        ?.upstreamBaseUrl,
    ).toBe("https://api.example.com/v1");
  });

  test("buildAliasPlan output composes through enrichProxyAliasesCompat into a loadable models.yml", async () => {
    const aliasProviders = buildAliasPlan(FALLBACK_PLAN).aliasProviders;
    const enriched = enrichProxyAliasesCompat({ host: LLM_PROXY_HOST, aliases: aliasProviders });
    const yaml = capabilityHostsYaml([], enriched);
    const dir = await mkdtemp(join(tmpdir(), "alias-plan-models-"));
    const authStorage = await createInMemoryAuthStorage();
    try {
      await writeFile(join(dir, "models.yml"), yaml, "utf8");
      const registry = new ModelRegistry(authStorage, join(dir, "models.yml"));
      expect(registry.getError()).toBeUndefined();
      const model = registry.find("b0-opencode-zen", "deepseek-v4.1-flash");
      expect(model).toBeDefined();
      expect(model?.thinking?.dialectUnverified).toBeFalsy();
    } finally {
      authStorage.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("flag off ignores the fallback plan and keeps the direct path", async () => {
    const db = await claimedDb(false);
    const sandbox = sandboxDouble();
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        fallback: {
          plan: FALLBACK_PLAN,
          reviewId: "review-fixture-1",
          deploymentMode: "saas",
        },
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    expect(sandbox.events).not.toContain("arm");
    const paidOpts = sandbox.state.paidOpts;
    expect(paidOpts?.env?.OMP_REVIEW_MODEL).toBe("opencode-zen/deepseek-v4.1-flash");
    const decoded = decodeCredentialPayloadWithMode(paidOpts?.stdin ?? "");
    expect(decoded.capability).toBe(false);
    expect(decoded.pools["opencode-zen"]).toEqual([BUILTIN_FIXTURE_KEY]);
    const runtimeInput = JSON.parse(sandbox.state.writtenInput ?? "{}") as {
      proxyMode?: unknown;
      poolManifest?: unknown;
    };
    expect(runtimeInput.proxyMode).toBeUndefined();
    expect(runtimeInput.poolManifest).toBeUndefined();
  });

  test("a chain provider without a keyed alias fails closed before writing or executing", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const plan: FallbackPlan = {
      ...FALLBACK_PLAN,
      bots: [{ ...FALLBACK_PLAN.bots[0]!, keyIds: { opencode: ["key-id-1"] } }],
    };
    const error = await launchReviewRunner(
      launchInput(sandbox, db, {
        ...BILLING,
        fallback: { plan, reviewId: "review-fixture-1", deploymentMode: "saas" },
        llmProxy: { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY },
      }),
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConfigUnresolvedError);
    expect((error as Error).message).toContain("bot bot-1 provider google has no proxy alias");
    expect(sandbox.events).not.toContain("write");
    expect(sandbox.events).not.toContain("arm");
    expect(sandbox.events).not.toContain("exec");
  });

  test("colliding aliases within one bot get a numeric suffix", async () => {
    const db = await claimedDb(true);
    const sandbox = sandboxDouble();
    const plan: FallbackPlan = {
      ...FALLBACK_PLAN,
      bots: [
        {
          ...FALLBACK_PLAN.bots[1]!,
          customProviders: [
            {
              provider_id: "my.custom",
              base_url: "https://a.example.com/v1",
              api: "openai-completions",
              model_ids: ["m1"],
            },
            {
              provider_id: "my_custom",
              base_url: "https://b.example.com/v1",
              api: "openai-completions",
              model_ids: ["m2"],
            },
          ],
          keyIds: { "my.custom": ["k1"], my_custom: ["k2"] },
          modelChain: "my.custom/m1, my_custom/m2",
          modelOverrides: {},
        },
      ],
    };
    const launched = (await launchReviewRunner(
      launchInput(sandbox, db, {
        ...BILLING,
        fallback: { plan, reviewId: "review-fixture-1", deploymentMode: "saas" },
        llmProxy: { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY },
      }),
    )) as PaidLaunch;

    expect(launched.kind).toBe("launched");
    const record = sandbox.state.armed[0]!;
    expect(record.aliases?.map((alias) => alias.alias)).toEqual([
      "b0-my_custom",
      "b0-my_custom-2",
    ]);
    expect(sandbox.state.paidOpts?.env?.OMP_REVIEW_MODEL).toBe(
      "b0-my_custom/m1,b0-my_custom-2/m2",
    );
  });

  test("missing billing identity fails closed before writing or executing", async () => {
    for (const partial of [
      {},
      { reviewId: "review-fixture-1" },
      { reviewId: "review-fixture-1", deploymentMode: "saas" as const },
    ]) {
      const db = await claimedDb(true);
      const sandbox = sandboxDouble();
      const error = await launchReviewRunner(
        launchInput(sandbox, db, {
          ...partial,
          fallback: { plan: FALLBACK_PLAN, reviewId: "review-fixture-1", deploymentMode: "saas" },
          llmProxy: { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY },
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ConfigUnresolvedError);
      expect((error as Error).message).toBe(
        `attempt ${ATTEMPT}: the LLM proxy multi-bot fallback needs its billing identity — nothing was launched`,
      );
      expect(sandbox.events).not.toContain("write");
      expect(sandbox.events).not.toContain("arm");
      expect(sandbox.events).not.toContain("exec");
    }
  });
});

function countingSettingsDb(db: TestD1): { db: D1Like; reads: string[] } {
  const reads: string[] = [];
  const wrap = (sql: string, statement: D1StatementLike): D1StatementLike => ({
    bind: (...values: unknown[]) => {
      if (sql.includes("FROM review_runtime_settings WHERE key = ?1")) {
        reads.push(String(values[0]));
      }
      return wrap(sql, statement.bind(...values));
    },
    first: () => statement.first(),
    all: () => statement.all(),
    run: () => statement.run(),
  });
  return {
    reads,
    db: {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (statements: D1StatementLike[]) => db.batch(statements),
    },
  };
}

describe("pipeline integration — proxy snapshot, plan digest and segment billing", () => {
  test("prepareReviewAttempt returns the passed snapshot with its plan and reads no settings", async () => {
    const db = createMigratedTestD1();
    const sandbox = sandboxDouble();
    const counted = countingSettingsDb(db);
    const input = prepareInput(db, sandbox);
    const snapshot = { enabled: true, policy: DEFAULT_LLM_PROXY_POLICY, plan: FALLBACK_PLAN };

    const prepared = await prepareReviewAttempt({
      ...input,
      deps: { ...input.deps, env: { ...input.deps.env, DB: counted.db } },
      llmProxy: snapshot,
    });

    expect(prepared.llmProxy).toEqual(snapshot);
    expect(prepared.llmProxy?.plan?.configDigest).toBe(FALLBACK_PLAN.configDigest);
    expect(sandbox.state.provisionOpts?.llmProxy).toEqual({ host: "llm-proxy.internal" });
    expect(counted.reads).toEqual([]);
  });

  test("reviewIdForPayload matches the attempt review id formula", () => {
    expect(reviewIdForPayload(PAYLOAD)).toBe(
      idemKey({
        installation_id: PAYLOAD.installation_id,
        owner: PAYLOAD.owner,
        repo: PAYLOAD.repo,
        pr_number: PAYLOAD.pr_number,
        head_sha: PAYLOAD.head_sha || "no-sha",
      }),
    );
    expect(reviewIdForPayload({ ...PAYLOAD, head_sha: "" })).not.toBe(reviewIdForPayload(PAYLOAD));
  });

  test("measureProviderConfig uses the plan configDigest as its digest", async () => {
    const modelOverrides = { "code-reviewer": "opencode/deepseek-v4.1-flash" };
    const base = await measureProviderConfig(modelOverrides, [CUSTOM_PROVIDER]);
    const planned = await measureProviderConfig(modelOverrides, [CUSTOM_PROVIDER], FALLBACK_PLAN);
    const json = runnerProviderConfigJson(modelOverrides, [CUSTOM_PROVIDER]);

    expect(planned.bytes).toBe(base.bytes);
    expect(base.digest).toBe(await sha256Hex(json));
    expect(planned.digest).toBe(FALLBACK_PLAN.configDigest);
    expect(planned.digest).not.toBe(base.digest);
    const changed = await measureProviderConfig(modelOverrides, [CUSTOM_PROVIDER], {
      ...FALLBACK_PLAN,
      configDigest: "digest-fixture-changed",
    });
    expect(changed.digest).toBe("digest-fixture-changed");
    expect(changed.digest).not.toBe(planned.digest);
  });

  test("the measured digest tracks a plan whose bot configuration changed", async () => {
    const db = await createSeededTestD1();
    const input = {
      db,
      mode: "self-hosted" as const,
      appId: TEST_APP_ID,
      workspaceId: "default",
      level: "default" as const,
      now: new Date(),
      encryptionKey: TEST_KEY,
      attemptId: ATTEMPT,
      admissionBotId: TEST_APP_ID,
    };
    const first = await buildFallbackPlan(input);
    if (first.kind !== "planned") throw new Error(`plan refused: ${first.refusal.kind}`);
    const store = createAppConfigStore(db, TEST_KEY);
    await store.addProviderKey(
      { botId: TEST_APP_ID, workspaceId: "default", role: "owner" },
      TEST_APP_ID,
      "opencode",
      "sk-fixture-second-key-0001",
    );
    const second = await buildFallbackPlan(input);
    if (second.kind !== "planned") throw new Error(`plan refused: ${second.refusal.kind}`);

    expect(second.plan.configDigest).not.toBe(first.plan.configDigest);
    expect((await measureProviderConfig(undefined, undefined, first.plan)).digest).toBe(
      first.plan.configDigest,
    );
    expect((await measureProviderConfig(undefined, undefined, second.plan)).digest).toBe(
      second.plan.configDigest,
    );
  });

  test("resolveUnchargedDecision with segmentBilling rebinds and returns the digest without charging", async () => {
    const db = createMigratedTestD1();
    const nowMs = Date.now();
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(PAYLOAD),
      attemptId: ATTEMPT,
      payload: PAYLOAD,
      nowMs,
      createdMs: nowMs,
      enqueuedMs: 0,
      deadlineMs: nowMs + 600_000,
    });
    expect(
      await recordInputAdmission(db, {
        attemptId: ATTEMPT,
        admission: {
          code: "review.input.admitted",
          headSha: SHA,
          bytes: 100,
          limit: 1_302_528,
          digest: "admitted-digest",
          providerConfigDigest: "old-digest",
          providerConfigBytes: 10,
        },
        nowMs,
      }),
    ).toBe(true);
    const admission = await readInputAdmission(db, ATTEMPT);
    if (admission === null) throw new Error("expected an admitted input");
    const providerConfig = await measureProviderConfig(
      { "code-reviewer": "opencode/deepseek-v4.1-flash" },
      undefined,
      FALLBACK_PLAN,
    );
    const binding = configBindingState(admission, providerConfig);
    expect(binding).toBe("changed");

    const digest = await resolveUnchargedDecision(
      { env: { DB: db } } as unknown as ProcessDeps,
      { attemptId: ATTEMPT, payload: PAYLOAD, level: "default", usageWorkspaceId: "default" } as unknown as AttemptRef,
      admission,
      providerConfig,
      binding,
      "default",
      SHA,
      "default",
      true,
    );

    expect(digest).toBe(providerConfig.digest);
    expect((await readInputAdmission(db, ATTEMPT))?.providerConfigDigest).toBe(providerConfig.digest);
    const usageRows = db.raw.query("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number };
    expect(usageRows.n).toBe(0);
  });

  test("launchReviewAttempt fails closed when the admitted fallback plan drifted", async () => {
    const db = createMigratedTestD1();
    db.raw
      .prepare(
        `INSERT INTO review_launches (attempt_id, state, claimed_at_ms)
         VALUES (?, 'provisioned', ?)`,
      )
      .run(ATTEMPT, Date.now());
    const deps = {
      env: { DB: db, DASHBOARD_ENCRYPTION_KEY: TEST_KEY },
    } as unknown as ProcessDeps;
    const ref = {
      payload: PAYLOAD,
      attemptId: ATTEMPT,
      level: "default",
      usageWorkspaceId: "default",
    } as unknown as AttemptRef;

    await expect(
      launchReviewAttempt(deps, ref, {} as never, undefined, {
        enabled: true,
        policy: DEFAULT_LLM_PROXY_POLICY,
        plan: FALLBACK_PLAN,
      }),
    ).rejects.toThrow(
      `attempt ${ATTEMPT}: the admitted multi-bot fallback chain changed (bot_missing) — nothing was launched`,
    );
    expect(await readInputAdmission(db, ATTEMPT)).toBeNull();
    expect((db.raw.query("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number }).n).toBe(0);
    db.raw.close();
  });

  test("a usage-segment row counts as charge evidence for the attempt", async () => {
    const db = createMigratedTestD1();
    const nowMs = Date.now();
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(PAYLOAD),
      attemptId: ATTEMPT,
      payload: PAYLOAD,
      nowMs,
      createdMs: nowMs,
      enqueuedMs: 0,
      deadlineMs: nowMs + 600_000,
    });
    const admission = {
      code: "review.input.admitted" as const,
      headSha: SHA,
      bytes: 100,
      limit: 1_302_528,
      digest: "admitted-digest",
    };
    expect(await recordInputAdmission(db, { attemptId: ATTEMPT, admission, nowMs })).toBe(true);
    db.raw
      .prepare(
        `INSERT INTO usage_events (review_id, seq, execution_token, workspace_id, occurred_at)
         VALUES ('review-segment', 1, ?, 'default', ?)`,
      )
      .run(`usage-segment:${ATTEMPT}:bot-a`, new Date(nowMs).toISOString());
    const providerConfig = await measureProviderConfig(undefined, undefined);

    await expect(
      resolveUnchargedDecision(
        { env: { DB: db } } as unknown as ProcessDeps,
        { attemptId: ATTEMPT, payload: PAYLOAD, level: "default", usageWorkspaceId: "default" } as unknown as AttemptRef,
        admission,
        providerConfig,
        "ok",
        "default",
        SHA,
        "default",
        true,
      ),
    ).rejects.toBeInstanceOf(WorkflowInputConfigChangedError);
  });

  test("resolveUnchargedDecision logs a warning when the charge lookup throws and preserves unproven fallback", async () => {
    const db = createMigratedTestD1();
    const nowMs = Date.now();
    await reserveAttemptHandoff(db, {
      deliveryKey: deliveryKeyOf(PAYLOAD),
      attemptId: ATTEMPT,
      payload: PAYLOAD,
      nowMs,
      createdMs: nowMs,
      enqueuedMs: 0,
      deadlineMs: nowMs + 600_000,
    });
    const admission = {
      code: "review.input.admitted" as const,
      headSha: SHA,
      bytes: 100,
      limit: 1_302_528,
      digest: "admitted-digest",
    };
    expect(await recordInputAdmission(db, { attemptId: ATTEMPT, admission, nowMs })).toBe(true);
    const providerConfig = await measureProviderConfig(undefined, undefined);
    let threw = false;
    const failingDb = {
      ...db,
      prepare(sql: string) {
        if (!threw && sql.includes("FROM usage_events")) {
          threw = true;
          throw new Error("D1_ERROR: synthetic lookup fault");
        }
        return db.prepare(sql);
      },
    };
    const warnings: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
    const deps = {
      env: { DB: failingDb },
      log: {
        info: () => {},
        warn: (fields: Record<string, unknown>, msg?: string) => {
          warnings.push({ fields, msg });
        },
        error: () => {},
      },
    } as unknown as ProcessDeps;

    const digest = await resolveUnchargedDecision(
      deps,
      { attemptId: ATTEMPT, payload: PAYLOAD, level: "default", usageWorkspaceId: "default" } as unknown as AttemptRef,
      admission,
      providerConfig,
      "ok",
      "default",
      SHA,
      "default",
      true,
    );
    expect(digest).toBe(providerConfig.digest);
    expect(
      warnings.some(
        (w) =>
          w.fields.attempt_id === ATTEMPT &&
          typeof w.fields.error_cause === "string" &&
          w.fields.error_cause.includes("D1_ERROR: synthetic lookup fault"),
      ),
    ).toBe(true);
    db.raw.close();
  });
});
