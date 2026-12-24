---
module: review-orchestrator
date: 2026-08-25
last_updated: 2026-12-25
problem_type: best_practice
category: best-practices
severity: high
tags:
  - omp
  - pi-coding-agent
  - review-session
  - tool-whitelist
  - settings-isolation
  - project-discovery
  - spawn-allowlist
  - sandbox
applies_when:
  - Building one-shot AI review/analysis sessions on @oh-my-pi/pi-coding-agent
  - Restricting agent tool surface to read-only
  - Disabling outbound network inside agent sessions
  - Running review sessions with cwd inside an untrusted PR clone
related_components:
  - mstar-harness plugin
  - findings schema parser
---

# Isolated omp review sessions: verified SDK surface and hardening gates

## Context

mstar-inspector M0 spike verified that `@oh-my-pi/pi-coding-agent@18.0.4` can host one-shot, read-only PR review sessions under Bun 1.4.0. Everything below was verified against installed `.d.ts` files and two live runs (smoke + CLI e2e). Plugin: morning-star-harness 3.2.6 loaded from a local checkout.

## Guidance

Verified API surface (with type anchors at 18.0.4):

| Need | API | Anchor |
|------|-----|--------|
| In-memory session manager | `SessionManager.inMemory()` | `session-manager.d.ts:466` |
| Create session | `createAgentSession({...})` → `{ session }` | `sdk.d.ts` |
| Read-only tools | `restrictToolNames: true` + `toolNames: ["read","grep","glob"]` | `sdk.d.ts:177-179` |
| Local plugin load | `additionalExtensionPaths: [<plugin root>]` + `disableExtensionDiscovery: true`; root resolved via **`HARNESS_PLUGIN_ROOT` env var (primary, portable — CI-proven)** → sibling `../mstar-harness` checkout → clear configuration error naming `HARNESS_PLUGIN_ROOT` (resolution **fails closed**; there is no absolute-path fallback) | `sdk.d.ts:104-106` |
| Skill load | `loadSkillsFromDir(<dir>)` | `skills.d.ts:51-57` |
| Lifecycle | `AgentSession.prompt()` / `getLastAssistantMessage()` / `dispose()` | `agent-session.d.ts:210/278/540` |
| Settings isolation | `Settings.isolated({ "fetch.enabled": false })` passed as `options.settings` | `settings.d.ts:56-63`, `sdk.d.ts:228` |

Hard rules learned the hard way:

1. **Tool whitelist ≠ network isolation.** `restrictToolNames` keeps the `read` tool's URL-fetch path; `fetch.enabled` defaults to `true`. Pass `Settings.isolated({ "fetch.enabled": false })` as `options.settings` — this also skips `Settings.init()`, so user `~/.omp` config never leaks into the session. Residual gap: `ssh://` internal-read protocol is NOT settings-gated; file it under container/Sandbox isolation for production.
2. **One session per review, dispose in `finally`, fresh `mkdtemp` cwd.** Never reuse sessions across requests; never run with cwd = repo root.
3. **Project discovery is not gated by session isolation flags.** On pinned `@oh-my-pi/pi-coding-agent@19.8.10`, `disableExtensionDiscovery`, `Settings.isolated`, `restrictToolNames`, `enableMCP: false` and `enableLsp: false` do NOT stop project-level discovery from reading the session `cwd` (and its ancestor walk): `.omp/agents/*.md`, `.omp/plugins/installed_plugins.json` (plugin-owned agents/skills/commands/hooks/tools/MCP), `.omp/rules`/`RULES.md`, `.omp/AGENTS.md`, `.agent(s)/rules|AGENTS.md|SYSTEM.md|commands`, standalone `AGENTS.md`/`CLAUDE.md`, `.claude/CLAUDE.md` + `.claude/commands`, `.opencode/commands`, `.omp/commands`, `.omp/prompts`, `WATCHDOG.*`, `.omp/SYSTEM.md`/`SYSTEM_TEMPLATE.md`, `.omp/config.yml`/`.omp/settings.json`, `.omp/hooks/*`, `.omp/tools/*`, `.omp/skills/*`, `.omp/mcp.json`/`.mcp.json`/`mcp.json`, `.codex/config.toml`, `opencode.json[c]`, and `ssh.json`/`.ssh.json` (consumed by the `read` tool's `ssh://` scheme). When `cwd` is an untrusted PR clone, quarantine every one of those pre-existing entries out of the clone before installing runner-owned seats and calling `createAgentSession`, restore them in `finally` after runner-file cleanup, and log the quarantined entry names. Quarantine also covers matching entries in the ancestor directories the SDK walk reaches (from `dirname(cwd)` through the git repository root, never into home or the temp ceilings), logged relative to `cwd` (e.g. `../.agents`) and restored in reverse order. Also pass explicit `noContextFiles: true`, `rules: []`, `promptTemplates: []` and `slashCommands: []` so no project surface survives quarantine. Keep whole-entry quarantine (e.g. `.omp`, `.claude`, `.agents`) rather than a per-file denylist: future SDK subpaths stay covered. Because whole in-scope trees become unreadable during the session, the seat notice requires a seat whose assigned scope includes any path under a quarantined entry to declare it as unscanned in the payload's coverage/unscanned tail — never silently skip it and never report the quarantine itself as a missing-file defect.
4. **The `task` tool spawns bundled agents unless a `spawns` allowlist is set.** The SDK appends bundled agents (`reviewer`, `task`, `scout`, `sonic`, `security-reviewer`) after filesystem discovery; `resolveSpawnPolicy(null | undefined | true)` returns unrestricted `"*"`, `structured-subagent` resolves any discovered name with no source filter, and the child tool list is the agent's own frontmatter `tools` (bundled `reviewer` declares `bash`). A deep parent with `toolNames: [...REVIEW_TOOL_NAMES, "task"]` must pass `spawns: <runner-owned seat names>` (e.g. `DEEP_SEAT_ROLES.join(",")`) so `defaultAgent` resolves to a runner-owned seat and every other agent is denied in preflight; seat sessions without `task` still need `spawns` for their own `runStructuredSubagent` calls. The SDK keeps `getSessionSpawns` on its internal `ToolSession` (constructed in `sdk.ts`), NOT on the `AgentSession` returned by `createAgentSession`: a wrapper/proxy around `AgentSession` must synthesize `getSessionSpawns: () => <configured policy>` instead of forwarding a missing member or returning `null` (which means unrestricted). Test fakes must mirror the real `AgentSession` shape (no `getSessionSpawns`) so the proxy behavior is actually exercised.
5. **Parse defensively**: model output → trim → `JSON.parse`; only on parse failure try ` ```json ` fence, then bare fence, then first-`{`..last-`}`. After ANY successful parse, run schema validation exactly once and return — never retry extraction after a schema miss (that silently recovers rejected payloads like `[{...valid finding...}]`).
6. **Degrade, don't crash**: schema failure → summary mode carrying the raw assistant text; session-level failure → explicit error (CLI exits non-zero with stderr only).
7. **Version discipline**: pin the SDK exactly; record plugin version in outputs; expect fast API iteration.

## Why This Matters

These gates are the product's security boundary: reviewer sessions handle untrusted PR content. The fetch-isolation and no-retry-parse findings were both raised by QC after initial implementation looked green — surface-level whitelist checks miss them.

## When to Apply

Any `pi-coding-agent` embedding that must be read-only and offline. For multi-tenant/target-repo work, add Cloudflare Sandbox per-repo isolation on top (M1).

## Examples

Working reference: `packages/runner/src/runtime-omp.ts` + `src/review/schema.ts`. Live evidence: raw output 9423 chars → 5 findings (smoke), CLI e2e 4 then 3 findings, verdict `request_changes`, ~136 s per review — budget queue timeouts accordingly.

Project-discovery containment reference: `quarantineProjectDiscovery`, `QUARANTINED_PROJECT_ENTRIES`, `SEAT_SESSION_SPAWNS`, `asToolSession` and the `spawns` values in `buildSessionOptions` / `deepSessionOptions` in `packages/runner/src/runtime-omp.ts`, covered by `tests/review/f1-containment.test.ts` (session containment, dispatch allowlist) and `tests/review/quarantine.test.ts` (discovery quarantine incl. ancestor walk, symlink/EXDEV/rollback/restore-failure branches).
