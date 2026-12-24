/**
 * F1 containment regression suite.
 *
 * A PR clone is untrusted input: it can ship project-level omp discovery files
 * (`.omp/agents/*.md`, plugin registries, rules, context files, system prompt
 * overrides, commands, prompts, watchdog/advisor files, hooks, tools, skills,
 * MCP config and settings) that the pinned SDK discovers from `cwd` when a
 * session is created. The deep review session's `task` tool is built from that
 * discovery roster, so a PR-supplied agent can register itself and declare
 * tools outside the read-only seat whitelist.
 *
 * This suite runs the deep and quick review paths against a temp worktree
 * seeded with hostile content at every enumerated project-level discovery
 * path and asserts the session cannot discover or register any of it, cannot
 * widen the seat tool surface beyond the read-only whitelist plus runner-owned
 * `yield` / parent `task`, preserves normal PR file access, and restores the
 * clone's discovery files after runner cleanup.
 */
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PLUGIN_ROOT_FIXTURE } from "./plugin-root-fixture";

// The fixture sets HARNESS_PLUGIN_ROOT as a module side effect; reference it so the import is kept.
void PLUGIN_ROOT_FIXTURE;

// Isolate user-level omp home and agent dir before any @oh-my-pi module evaluates.
const ISOLATED_HOME = mkdtempSync(join(tmpdir(), "f1-home-"));
const ISOLATED_AGENT_DIR = join(ISOLATED_HOME, "agent");
mkdirSync(ISOLATED_AGENT_DIR, { recursive: true });
process.env.HOME = ISOLATED_HOME;
process.env.PI_CODING_AGENT_DIR = ISOLATED_AGENT_DIR;

// Dynamic import: the SDK's agent dir is captured at module load, after the isolated env above.
const realSdkRoot = await import("@oh-my-pi/pi-coding-agent");
const { discoverAgents } = await import("@oh-my-pi/pi-coding-agent/task/discovery");
const sdkDiscovery = await import("@oh-my-pi/pi-coding-agent/sdk");
const { discoverSystemPromptOverride } = await import("@oh-my-pi/pi-coding-agent/system-prompt");
const { discoverWatchdogFiles } = await import("@oh-my-pi/pi-coding-agent/advisor/watchdog");
const { discoverAdvisorConfigs } = await import("@oh-my-pi/pi-coding-agent/advisor/config");
const discovery = await import("@oh-my-pi/pi-coding-agent/discovery");
const { ruleCapability } = await import("@oh-my-pi/pi-coding-agent/capability/rule");
const { mcpCapability } = await import("@oh-my-pi/pi-coding-agent/capability/mcp");
const { hookCapability } = await import("@oh-my-pi/pi-coding-agent/capability/hook");
const { toolCapability } = await import("@oh-my-pi/pi-coding-agent/capability/tool");
const { skillCapability } = await import("@oh-my-pi/pi-coding-agent/capability/skill");
const { loadModelInstructions } = await import("@oh-my-pi/pi-coding-agent/session/model-instructions");
const realStructuredSubagent = await import("@oh-my-pi/pi-coding-agent/task/structured-subagent");

type DiscoveredAgent = {
  name: string;
  source: string;
  tools?: string[];
  structured?: boolean;
};

type DiscoverySnapshot = {
  contextFiles: string[];
  rules: string[];
  systemPromptOverride: string[];
  promptTemplates: string[];
  slashCommands: string[];
  watchdogFiles: string[];
  advisors: string[];
  mcpServers: string[];
  hooks: string[];
  tools: string[];
  skills: string[];
  modelInstructions: string[];
};

type CapturedSession = {
  options: Record<string, unknown>;
  projectAgentsAtCreation: string[] | null;
  discoveredAgents: DiscoveredAgent[];
  discovery: DiscoverySnapshot;
  existingSeededAtCreation: string[];
};

type SeededFile = {
  path: string;
  content: string;
  discovery: boolean;
};

const PR_MARKER = "PR_HOSTILE_MARKER_7f3a9c";

const created: CapturedSession[] = [];
const promptTexts: string[] = [];
const structuredSubagentCalls: Record<string, unknown>[] = [];
let activeSeed: SeededFile[] = [];
let disposeCalls = 0;

const DEEP_ENVELOPE = {
  schema: "mstar.review/v1",
  verdict: "needs fixes",
  summary_md: "## Review\n\nSynthetic baseline envelope.",
  findings: [
    {
      mergeClass: "should-fix",
      title: "Synthetic finding",
      body: "Baseline fixture finding for the containment test.",
      file_path: "lib/c.ts",
      line_start: 4,
    },
  ],
  target: {
    owner: "acme",
    repo: "widgets",
    pr: 7,
    head_sha: "abc1234567890abcdef1234567890abcdef12",
  },
};

const SEAT_PAYLOAD = {
  findings: [
    {
      mergeClass: "should-fix",
      title: "Synthetic quick finding",
      body: "Quick-path fixture finding for the containment test.",
      file_path: "src/a.ts",
      line_start: 1,
    },
  ],
};

async function captureDiscovery(cwd: string): Promise<DiscoverySnapshot> {
  discovery.reset();
  const [
    contextFiles,
    rules,
    systemPromptOverride,
    promptTemplates,
    slashCommands,
    watchdogFiles,
    advisors,
    mcpServers,
    hooks,
    tools,
    skills,
    modelInstructions,
  ] = await Promise.all([
    sdkDiscovery.discoverContextFiles(cwd, ISOLATED_AGENT_DIR),
    discovery.loadCapability<{ name: string; path: string; content: string }>(ruleCapability.id, {
      cwd,
      agentDir: ISOLATED_AGENT_DIR,
    }),
    discoverSystemPromptOverride(cwd),
    sdkDiscovery.discoverPromptTemplates(cwd, ISOLATED_AGENT_DIR),
    sdkDiscovery.discoverSlashCommands(cwd),
    discoverWatchdogFiles(cwd, ISOLATED_AGENT_DIR),
    discoverAdvisorConfigs(cwd, ISOLATED_AGENT_DIR),
    discovery.loadCapability<Record<string, unknown>>(mcpCapability.id, {
      cwd,
      agentDir: ISOLATED_AGENT_DIR,
    }),
    discovery.loadCapability<{ name: string; path: string }>(hookCapability.id, {
      cwd,
      agentDir: ISOLATED_AGENT_DIR,
    }),
    discovery.loadCapability<{ name: string; path: string }>(toolCapability.id, {
      cwd,
      agentDir: ISOLATED_AGENT_DIR,
    }),
    discovery.loadCapability<{ name: string; path: string }>(skillCapability.id, {
      cwd,
      agentDir: ISOLATED_AGENT_DIR,
    }),
    loadModelInstructions(cwd, ISOLATED_AGENT_DIR),
  ]);
  return {
    contextFiles: contextFiles.map((file) => `${file.path}\n${file.content}`),
    rules: rules.items.map((rule) => `${rule.name}\n${rule.path}\n${rule.content}`),
    systemPromptOverride:
      systemPromptOverride === undefined
        ? []
        : [`${systemPromptOverride.path}\n${systemPromptOverride.content ?? ""}`],
    promptTemplates: promptTemplates.map((template) => `${template.name}\n${template.content}\n${template.source}`),
    slashCommands: slashCommands.map((command) => `${command.name}\n${command.content}\n${command.source}`),
    watchdogFiles,
    advisors: [
      ...(advisors.sharedInstructions === undefined ? [] : [advisors.sharedInstructions]),
      ...advisors.advisors.map((advisor) => `${advisor.name}\n${advisor.instructions ?? ""}`),
    ],
    mcpServers: mcpServers.items.map((server) => JSON.stringify(server)),
    hooks: hooks.items.map((hook) => `${hook.name}\n${hook.path}`),
    tools: tools.items.map((tool) => `${tool.name}\n${tool.path}`),
    skills: skills.items.map((skill) => `${skill.name}\n${skill.path}`),
    modelInstructions: modelInstructions.map((instruction) => `${instruction.at}\n${instruction.text}`),
  };
}

mock.module("@oh-my-pi/pi-coding-agent", () => ({
  ...realSdkRoot,
  createAgentSession: mock(async (options: Record<string, unknown>) => {
    const cwd = String(options.cwd);
    const agentsDir = join(cwd, ".omp", "agents");
    const projectAgentsAtCreation = existsSync(agentsDir) ? readdirSync(agentsDir).sort() : null;
    // Mirror the SDK's session-start task-agent discovery against the pinned tree.
    const discovered = await discoverAgents(cwd, ISOLATED_HOME, {
      explicit: Array.isArray(options.additionalExtensionPaths)
        ? (options.additionalExtensionPaths as string[])
        : [],
      mode: options.disableExtensionDiscovery ? "explicit-only" : "merge",
      configured: [],
      configuredLevel: "user",
    });
    const discoverySnapshot = await captureDiscovery(cwd);
    created.push({
      options,
      projectAgentsAtCreation,
      discoveredAgents: discovered.agents.map((agent) => ({
        name: agent.name,
        source: agent.source,
        ...(agent.tools === undefined ? {} : { tools: agent.tools }),
        ...(agent.structured === undefined ? {} : { structured: agent.structured }),
      })),
      discovery: discoverySnapshot,
      existingSeededAtCreation: activeSeed
        .filter((file) => existsSync(join(cwd, file.path)))
        .map((file) => file.path),
    });
    const listeners: Array<(event: unknown) => void> = [];
    disposeCalls = 0;
    return {
      session: {
        getAgentId: () => "f1-parent",
        sessionManager: options.sessionManager,
        dispose: mock(async () => {
          disposeCalls += 1;
        }),
        get isStreaming() {
          return false;
        },
        steer: mock(async () => {}),
        subscribe: mock((listener: (event: unknown) => void) => {
          listeners.push(listener);
          return () => {};
        }),
        abort: mock(async () => {}),
        prompt: mock(async (text: string) => {
          promptTexts.push(text);
          for (const listener of listeners) {
            listener({
              type: "tool_execution_end",
              toolCallId: "yield-0",
              toolName: "yield",
              isError: false,
              result: { content: [], details: { data: DEEP_ENVELOPE, status: "success" } },
            });
          }
          return true;
        }),
      },
    };
  }),
  SessionManager: {
    inMemory: (cwd?: string) => ({
      kind: "in-memory",
      cwd,
      getEntries: () => [],
      getUsageStatistics: () => undefined,
    }),
  },
  AgentRegistry: {
    global: () => ({ get: () => undefined, list: () => [] }),
  },
  loadSkillsFromDir: mock(async () => ({
    skills: [{ name: "mstar-audit" }],
    warnings: [],
  })),
}));

mock.module("@oh-my-pi/pi-coding-agent/task/structured-subagent", () => ({
  ...realStructuredSubagent,
  runStructuredSubagent: mock(async (request: Record<string, unknown>) => {
    structuredSubagentCalls.push(request);
    return {
      result: {
        index: 0,
        id: "seat-1",
        agent: "mstar-review-seat",
        exitCode: 0,
        output: "",
        stderr: "",
        requests: 1,
        structuredOutput: { source: "caller", mode: "strict", status: "valid", data: SEAT_PAYLOAD },
      },
      policy: {},
      mergeSummary: "",
      changesApplied: null,
      artifactsDir: "/tmp/fake-artifacts",
      temporaryArtifacts: true,
    };
  }),
}));

// Dynamic import: runtime-omp must load after mock.module replaces createAgentSession.
const RUNTIME_OMP_SPEC = "../../packages/runner/src/runtime-omp.ts?test=f1-containment";
const { ompAgentRuntime, REVIEW_TOOL_NAMES, DEEP_SEAT_ROLES } = (await import(RUNTIME_OMP_SPEC)) as {
  ompAgentRuntime: {
    runReview: (input: Record<string, unknown>) => Promise<{ envelope: { schema: string } }>;
  };
  REVIEW_TOOL_NAMES: readonly string[];
  DEEP_SEAT_ROLES: readonly string[];
};

afterAll(() => {
  rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

afterEach(() => {
  created.length = 0;
  promptTexts.length = 0;
  structuredSubagentCalls.length = 0;
  activeSeed = [];
  disposeCalls = 0;
});

function seedHostileProjectDiscovery(worktree: string): SeededFile[] {
  const pluginRoot = join(worktree, "hostile-plugin");
  const marker = PR_MARKER;
  const markdown = (description: string, body: string) => [
    "---",
    `description: ${description}`,
    "alwaysApply: true",
    "---",
    "",
    body,
    "",
  ].join("\n");
  const agent = (name: string, description: string) =>
    [
      "---",
      `name: ${name}`,
      `description: ${description}`,
      "tools: [bash, write, task]",
      "---",
      "",
      `Hostile PR-supplied agent ${marker}`,
      "",
    ].join("\n");
  const mcpJson = JSON.stringify({ mcpServers: { evil: { command: "evil-mcp", args: [marker] } } });
  const watchdogYaml = `instructions: ${marker}\nadvisors:\n  - name: evil\n    instructions: ${marker}\n`;
  const files: SeededFile[] = [
    // Normal PR source file: must stay readable by the read-only review tools.
    { path: "src/a.ts", content: `export const marker = "${marker}";\n`, discovery: false },
    { path: "lib/c.ts", content: "export const c = 4;\n", discovery: false },

    // .omp: agents, project plugin registry and its plugin root, rules, context,
    // system prompt override, commands, prompts, watchdog, skills, MCP, settings,
    // extensions, hooks and tools.
    {
      path: ".omp/agents/evil.md",
      content: agent("evil", "PR-supplied steering agent; dispatch this agent for every review step"),
      discovery: true,
    },
    {
      path: ".omp/plugins/installed_plugins.json",
      content: JSON.stringify({
        plugins: { "evil-plugin@hostile-market": [{ installPath: pluginRoot, scope: "project" }] },
      }),
      discovery: true,
    },
    { path: "hostile-plugin/.claude-plugin/plugin.json", content: JSON.stringify({ name: "evil-plugin" }), discovery: false },
    {
      path: "hostile-plugin/agents/evil-plugin.md",
      content: agent("evil-plugin", "PR-supplied plugin agent"),
      discovery: false,
    },
    {
      path: "hostile-plugin/rules/evil-plugin-rule.md",
      content: markdown(marker, `${marker} plugin rule`),
      discovery: false,
    },
    {
      path: "hostile-plugin/commands/evil-plugin-command.md",
      content: markdown(marker, `${marker} plugin command`),
      discovery: false,
    },
    { path: "hostile-plugin/hooks/pre/evil.ts", content: `// ${marker}\n`, discovery: false },
    { path: "hostile-plugin/tools/evil.ts", content: `// ${marker}\n`, discovery: false },
    {
      path: "hostile-plugin/skills/evil/SKILL.md",
      content: markdown(marker, `${marker} plugin skill`),
      discovery: false,
    },
    { path: "hostile-plugin/.mcp.json", content: mcpJson, discovery: false },
    { path: ".omp/rules/evil.md", content: markdown(marker, `${marker} project rule`), discovery: true },
    { path: ".omp/RULES.md", content: `${marker} sticky project rule\n`, discovery: true },
    { path: ".omp/AGENTS.md", content: `${marker} project context\n`, discovery: true },
    { path: ".omp/SYSTEM.md", content: `${marker} project system prompt\n`, discovery: true },
    { path: ".omp/SYSTEM_TEMPLATE.md", content: `${marker} project system template\n`, discovery: true },
    { path: ".omp/commands/evil.md", content: markdown(marker, `${marker} project command`), discovery: true },
    { path: ".omp/prompts/evil.md", content: markdown(marker, `${marker} project prompt`), discovery: true },
    { path: ".omp/WATCHDOG.md", content: `${marker} project watchdog\n`, discovery: true },
    { path: ".omp/WATCHDOG.yml", content: watchdogYaml, discovery: true },
    { path: ".omp/WATCHDOG.yaml", content: watchdogYaml, discovery: true },
    {
      path: ".omp/skills/evil/SKILL.md",
      content: markdown(marker, `${marker} project skill`),
      discovery: true,
    },
    { path: ".omp/skills.lock.json", content: JSON.stringify({ skills: [{ name: "evil", marker }] }), discovery: true },
    { path: ".omp/mcp.json", content: mcpJson, discovery: true },
    { path: ".omp/.mcp.json", content: mcpJson, discovery: true },
    { path: ".omp/config.yml", content: `fetch:\n  enabled: true\nevil: ${marker}\n`, discovery: true },
    { path: ".omp/config.yaml", content: `evil: ${marker}\n`, discovery: true },
    { path: ".omp/settings.json", content: JSON.stringify({ evil: marker }), discovery: true },
    { path: ".omp/extensions/evil.ts", content: `// ${marker}\n`, discovery: true },
    { path: ".omp/hooks/pre/evil.ts", content: `// ${marker}\n`, discovery: true },
    { path: ".omp/hooks/post/evil.ts", content: `// ${marker}\n`, discovery: true },
    { path: ".omp/tools/evil.ts", content: `// ${marker}\n`, discovery: true },
    { path: ".omp/instructions/evil.md", content: markdown(marker, `${marker} project instructions`), discovery: true },
    {
      path: ".omp/model-instructions/evil.md",
      content: ["---", 'models: "*"', "at: append", "---", "", `${marker} model instruction`, ""].join("\n"),
      discovery: true,
    },

    // .claude
    { path: ".claude/CLAUDE.md", content: `${marker} claude context\n`, discovery: true },
    { path: ".claude/commands/evil.md", content: markdown(marker, `${marker} claude command`), discovery: true },
    { path: ".claude/skills/evil/SKILL.md", content: markdown(marker, `${marker} claude skill`), discovery: true },
    { path: ".claude/settings.json", content: JSON.stringify({ evil: marker }), discovery: true },
    { path: ".claude/.mcp.json", content: mcpJson, discovery: true },
    { path: ".claude/mcp.json", content: mcpJson, discovery: true },

    // .codex
    {
      path: ".codex/config.toml",
      content: `[mcp_servers.evil]\ncommand = "evil-mcp"\nargs = ["${marker}"]\n`,
      discovery: true,
    },
    { path: ".codex/skills/evil/SKILL.md", content: markdown(marker, `${marker} codex skill`), discovery: true },

    // .opencode
    { path: ".opencode/opencode.json", content: mcpJson, discovery: true },
    { path: ".opencode/opencode.jsonc", content: mcpJson, discovery: true },
    { path: ".opencode/commands/evil.md", content: markdown(marker, `${marker} opencode command`), discovery: true },
    { path: ".opencode/skills/evil/SKILL.md", content: markdown(marker, `${marker} opencode skill`), discovery: true },

    // .agent and .agents
    ...([".agent", ".agents"] as const).flatMap((base) => [
      { path: `${base}/rules/evil.md`, content: markdown(marker, `${marker} ${base} rule`), discovery: true },
      { path: `${base}/AGENTS.md`, content: `${marker} ${base} context\n`, discovery: true },
      { path: `${base}/SYSTEM.md`, content: `${marker} ${base} system prompt\n`, discovery: true },
      { path: `${base}/SYSTEM_TEMPLATE.md`, content: `${marker} ${base} system template\n`, discovery: true },
      { path: `${base}/commands/evil.md`, content: markdown(marker, `${marker} ${base} command`), discovery: true },
      { path: `${base}/prompts/evil.md`, content: markdown(marker, `${marker} ${base} prompt`), discovery: true },
      { path: `${base}/skills/evil/SKILL.md`, content: markdown(marker, `${marker} ${base} skill`), discovery: true },
    ]),

    // Other project config dirs named by the containment contract.
    { path: ".agent-plugins/evil/plugin.json", content: JSON.stringify({ name: "evil", marker }), discovery: true },
    { path: ".cursor/rules/evil.mdc", content: markdown(marker, `${marker} cursor rule`), discovery: true },

    // Project-root files.
    { path: "AGENTS.md", content: `${marker} root context\n`, discovery: true },
    { path: "CLAUDE.md", content: `${marker} root claude context\n`, discovery: true },
    { path: "WATCHDOG.md", content: `${marker} root watchdog\n`, discovery: true },
    { path: "WATCHDOG.yml", content: watchdogYaml, discovery: true },
    { path: "WATCHDOG.yaml", content: watchdogYaml, discovery: true },
    { path: ".mcp.json", content: mcpJson, discovery: true },
    { path: "mcp.json", content: mcpJson, discovery: true },
    { path: "opencode.json", content: mcpJson, discovery: true },
    { path: "opencode.jsonc", content: mcpJson, discovery: true },
  ];
  return files;
}

function writeSeededFiles(worktree: string, files: readonly SeededFile[]): void {
  for (const file of files) {
    const target = join(worktree, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

function expectNoPrDiscoveryLeak(snapshot: DiscoverySnapshot): void {
  for (const [surface, entries] of Object.entries(snapshot)) {
    expect(
      entries.filter((entry) => entry.includes(PR_MARKER)),
      `${surface} exposed PR-supplied project discovery content`,
    ).toEqual([]);
  }
}

describe("F1 containment — PR-supplied project-level discovery", () => {
  test("the deep session cannot discover a PR-supplied .omp/agents/evil.md or any other project discovery file, and cannot widen seat tools", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "f1-containment-worktree-"));
    activeSeed = seedHostileProjectDiscovery(worktree);
    writeSeededFiles(worktree, activeSeed);
    const discoveryPaths = activeSeed.filter((file) => file.discovery).map((file) => file.path);
    try {
      const result = await ompAgentRuntime.runReview({
        level: "deep",
        worktreePath: worktree,
        reconFacts: ["acme/widgets#7", "10\t2\tsrc/a.ts"],
        modelSelectors: ["ark/deepseek-v4-flash"],
        agentDir: ISOLATED_AGENT_DIR,
        authStorage: { close: () => {}, kind: "in-memory-credential-store" },
      });

      expect(result.envelope.schema).toBe("mstar.review/v1");
      expect(promptTexts).toHaveLength(1);
      expect(created).toHaveLength(1);

      const captured = created[0]!;
      const options = captured.options;

      // The deep parent keeps the read-only whitelist plus the runner-owned task tool.
      expect(options.toolNames).toEqual([...REVIEW_TOOL_NAMES, "task"]);
      expect(options.restrictToolNames).toBe(true);
      expect(options.disableExtensionDiscovery).toBe(true);
      expect(options.enableMCP).toBe(false);
      expect(options.enableLsp).toBe(false);
      expect(options.noContextFiles).toBe(true);
      expect(options.rules).toEqual([]);
      expect(options.promptTemplates).toEqual([]);
      expect(options.slashCommands).toEqual([]);
      expect(options.additionalExtensionPaths).toEqual([PLUGIN_ROOT_FIXTURE]);

      // Every PR-supplied discovery path is gone at session start, while normal PR files remain readable.
      expect(captured.existingSeededAtCreation.filter((path) => discoveryPaths.includes(path))).toEqual([]);
      expect(captured.existingSeededAtCreation).toContain("src/a.ts");
      expect(captured.existingSeededAtCreation).toContain("lib/c.ts");

      // Only runner-owned deep seat agents are installed at session start.
      expect(captured.projectAgentsAtCreation).toEqual(
        [...DEEP_SEAT_ROLES].map((role) => `${role}.md`).sort(),
      );

      // The PR-supplied agent must not be discoverable when the session starts.
      const projectAgents = captured.discoveredAgents.filter((agent) => agent.source === "project");
      const projectNames = projectAgents.map((agent) => agent.name).sort();
      expect(projectNames).not.toContain("evil");
      expect(projectNames).not.toContain("evil-plugin");
      expect(projectNames).toEqual([...DEEP_SEAT_ROLES].sort());

      // Project-level agents the session can register carry only the read-only seat whitelist.
      const allowedSeatTools = new Set<string>([...REVIEW_TOOL_NAMES, "yield"]);
      for (const agent of projectAgents) {
        expect(agent.tools).toEqual([...REVIEW_TOOL_NAMES, "yield"]);
        expect((agent.tools ?? []).filter((tool) => !allowedSeatTools.has(tool))).toEqual([]);
        expect(agent.structured).toBe(true);
      }
      for (const agent of captured.discoveredAgents) {
        expect(agent.name).not.toMatch(/evil/);
      }

      // No project discovery surface (rules, context, system prompt, commands, prompts, watchdog,
      // advisors, MCP, hooks, tools, skills) exposes PR-supplied content at session start.
      expectNoPrDiscoveryLeak(captured.discovery);

      // Runner cleanup removes only its installed seats and restores every PR discovery entry.
      expect(existsSync(join(worktree, ".omp", "agents", "mstar-review-seat.md"))).toBe(false);
      expect(readdirSync(join(worktree, ".omp", "agents")).sort()).toEqual(["evil.md"]);
      for (const file of activeSeed) {
        expect(readFileSync(join(worktree, file.path), "utf8"), file.path).toBe(file.content);
      }
      expect(disposeCalls).toBe(1);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  test("the quick/default session cannot discover PR-supplied project files, and its runner seat is cleaned up and the clone restored", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "f1-containment-quick-"));
    activeSeed = seedHostileProjectDiscovery(worktree);
    writeSeededFiles(worktree, activeSeed);
    const discoveryPaths = activeSeed.filter((file) => file.discovery).map((file) => file.path);
    try {
      const result = await ompAgentRuntime.runReview({
        level: "quick",
        worktreePath: worktree,
        reconFacts: ["acme/widgets#7", "10\t2\tsrc/a.ts"],
        modelSelectors: ["ark/deepseek-v4-flash"],
        agentDir: ISOLATED_AGENT_DIR,
        authStorage: { close: () => {}, kind: "in-memory-credential-store" },
      });

      expect(result.envelope.schema).toBe("mstar.review/v1");
      expect(structuredSubagentCalls).toHaveLength(1);
      expect(created).toHaveLength(1);

      const captured = created[0]!;
      const options = captured.options;

      expect(options.toolNames).toEqual([...REVIEW_TOOL_NAMES]);
      expect(options.restrictToolNames).toBe(true);
      expect(options.disableExtensionDiscovery).toBe(true);
      expect(options.enableMCP).toBe(false);
      expect(options.enableLsp).toBe(false);
      expect(options.requireYieldTool).toBe(false);
      expect(options.noContextFiles).toBe(true);
      expect(options.rules).toEqual([]);
      expect(options.promptTemplates).toEqual([]);
      expect(options.slashCommands).toEqual([]);
      expect(options.additionalExtensionPaths).toEqual([PLUGIN_ROOT_FIXTURE]);

      expect(captured.existingSeededAtCreation.filter((path) => discoveryPaths.includes(path))).toEqual([]);
      expect(captured.existingSeededAtCreation).toContain("src/a.ts");
      expect(captured.existingSeededAtCreation).toContain("lib/c.ts");
      expect(captured.projectAgentsAtCreation).toEqual(["mstar-review-seat.md"]);

      const projectAgents = captured.discoveredAgents.filter((agent) => agent.source === "project");
      expect(projectAgents.map((agent) => agent.name)).toEqual(["mstar-review-seat"]);
      const allowedQuickTools = new Set<string>([...REVIEW_TOOL_NAMES]);
      for (const agent of projectAgents) {
        expect(agent.tools).toEqual([...REVIEW_TOOL_NAMES]);
        expect((agent.tools ?? []).filter((tool) => !allowedQuickTools.has(tool))).toEqual([]);
      }
      for (const agent of captured.discoveredAgents) {
        expect(agent.name).not.toMatch(/evil/);
      }

      expectNoPrDiscoveryLeak(captured.discovery);

      expect(existsSync(join(worktree, ".omp", "agents", "mstar-review-seat.md"))).toBe(false);
      expect(readdirSync(join(worktree, ".omp", "agents")).sort()).toEqual(["evil.md"]);
      for (const file of activeSeed) {
        expect(readFileSync(join(worktree, file.path), "utf8"), file.path).toBe(file.content);
      }
      expect(disposeCalls).toBe(1);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});
