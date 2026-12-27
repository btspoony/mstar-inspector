# ADR: Gate Remote MCP on the Pro entitlement at the minting and runtime boundaries

Status: implemented — `isMcpAllowedForPlan` (`src/dashboard/entitlement.ts`) is the single MCP entitlement predicate; `mcpTokenCreateRoute` answers `403 {"error":"mcp_requires_pro"}` on SaaS Free without minting, `mcpTokenListRoute` returns `{ tokens, mcp_allowed, plan_id }` while staying open, `mcpTokenRevokeRoute` stays open for legacy revocations, `handleMcpRequest` (`src/mcp/index.ts`) re-resolves the active plan on every request after bearer authentication and before JSON-RPC parsing/dispatch, `WorkspaceMcpTokensRow` shows a Pro lock notice with an upgrade link to `?tab=plan-usage`, self-hosted deployments remain always allowed, and rejected requests do not touch `last_used_at`
Spec: docs/specs/feature/remote-mcp.md § Plan entitlement

## Problem

Remote MCP shipped available to every workspace on every tier. Product tiering now separates the two: core completeness and quality features stay open to all tiers, while Pro differentiates on high-impact developer leverage and scale. Remote MCP belongs to Pro, but the entitlement has to hold at more than one surface and must survive plan changes after a token exists.

A minting-only check leaves every token minted before a downgrade working on `/mcp`, so a workspace that moves from Pro to Free keeps remote read access until someone revokes each token. A runtime-only check leaves Free workspaces able to mint tokens that always fail with `403`, and if the list and revoke routes were gated too, a downgraded workspace could not see or revoke its legacy tokens. The decision needs one rule shared by the endpoint, the settings API and the Settings UI, plus a clear line for which settings operations stay open on Free.

The Owner Product Tiering Principle:

- Core completeness and quality features stay open to ALL tiers: custom review rules, path ignore globs, target-branch filter, review output language, protected base-branch `.mstar-inspector.md` / `.github/mstar-inspector.md` instructions, one-click PR rerun, fix prompt, Quality Insights, Bot-PR policy, and the finding feedback loop.
- Pro differentiates strictly on high-impact developer leverage and scale: unlimited workspace members, Remote MCP access, private/BYOK Apps, and higher capacity ceilings.

Self-hosted deployments are not part of the SaaS commercial ladder: they resolve the `unlimited` plan and must keep their existing MCP behavior without a billing dependency.

## Decision

**One shared predicate, built on the existing free-tier rule.** `isMcpAllowedForPlan(planId, mode)` in `src/dashboard/entitlement.ts` returns `true` for `mode === "self-hosted"` and otherwise `!isFreeTierPlan(planId)`: SaaS allows `pro` and `unlimited`, denies `free`, `null` and `undefined`. `isFreeTierPlan` remains the one spelling of the free-tier rule. The runtime endpoint, the settings API routes and the Settings UI all derive their MCP entitlement from this predicate; no second plan check exists.

**The plan is resolved per request, not stored on the token.** `handleMcpRequest` in `src/mcp/index.ts` and the MCP settings routes call `resolveWorkspacePlan(db, workspaceId, mode, { includeAppCaps: false })` with `deploymentModeOf(c.env.DEPLOYMENT_MODE)`. `resolveWorkspacePlan` returns `unlimited` for self-hosted before any database read, otherwise the workspace's active subscription plan or the seeded `free` plan. A Pro-to-Free downgrade therefore takes effect on the very next `/mcp` request with an already-valid token, with no token sweep or redeploy.

**Dual-boundary MCP Pro gate.**

1. **Settings mint boundary.** `mcpTokenCreateRoute` in `src/dashboard/index.ts` checks `isMcpAllowedForPlan(plan.id, mode)` after `canManageApp` and before JSON body parsing or `mintWorkspaceMcpToken`; a disallowed plan returns HTTP `403` with body `{"error":"mcp_requires_pro"}` and writes no token row. `mcpTokenListRoute` returns `{ tokens, mcp_allowed, plan_id }`, where `mcp_allowed` is `isMcpAllowedForPlan(plan.id, mode)` and `plan_id` is the resolved plan id, and remains open on Free so legacy tokens stay visible. `mcpTokenRevokeRoute` remains open to `canManageApp` on Free so a downgraded workspace can revoke legacy tokens.
2. **Runtime boundary.** `handleMcpRequest` authenticates the bearer token with `authenticateWorkspaceMcpToken(..., { touchLastUsed: false })`, then resolves the active plan and checks `isMcpAllowedForPlan(plan.id, mode)` before reading or parsing the JSON-RPC payload and before dispatching any method or tool. A disallowed plan returns HTTP `403` with `Content-Type: application/json; charset=utf-8` and body `{"error":"mcp_requires_pro"}`; the response carries no `WWW-Authenticate` header, no JSON-RPC result, executes no tool, and does not update `last_used_at`. Only after the gate passes does `touchWorkspaceMcpTokenLastUsed` refresh `last_used_at` under the existing best-effort 60-second throttle. Self-hosted is always allowed.
3. **UI boundary.** `WorkspaceMcpTokensRow` (`src/spa/pages/WorkspaceMcpTokensRow.tsx`) reads `mcp_allowed` and `plan_id` from the list response; a missing or non-boolean `mcp_allowed` defaults to allowed so older responses keep the mint form. Before the list is loaded, initial entitlement comes from boot (`deploymentMode` and the workspace membership's `planId`); the loaded list always wins once loaded, and when neither source knows entitlement yet neither form nor lock renders. When `mcp_allowed === false` (or boot shows a SaaS Free workspace before loading), the row renders the Pro lock notice (`data-slot="mcp-token-pro-lock"`, copy from `workspace.mcpTokensProLockNotice`) and an upgrade link to `${apiBase()}/settings?tab=plan-usage` (the Plan & Usage tab) using `spaClick` (copy from `workspace.mcpTokensUpgradeAction`), hides the mint form, and keeps the legacy token list and Revoke action working. A `403 mcp_requires_pro` mint failure maps to `workspace.mcpTokensRequiresPro`, not the generic mint-failed copy.

**Why both boundaries are required.** The mint gate stops Free workspaces from creating new credentials, but it cannot revoke access that already exists when a workspace downgrades. The runtime gate re-checks the current plan on every request, so existing valid tokens stop immediately after downgrade. Keeping `GET` and `DELETE` open on Free is the complement: Free workspaces can still see and revoke legacy tokens rather than being stranded with credentials they cannot manage. A runtime-only gate would let Free workspaces mint tokens that can never succeed and, if listing or revocation were also plan-gated, would strand legacy tokens after downgrade.

**No token contract change.** Token format (`msm_...`), encryption, hashing, active cap, revocation and workspace isolation are unchanged; only the plan check, the `touchLastUsed` deferral and `touchWorkspaceMcpTokenLastUsed` are added around the existing paths.

## Alternatives considered

- **Gate only at token minting.** Rejected: an existing token minted on Pro keeps working after a Pro-to-Free downgrade, and closing that gap would require a revocation sweep or a stored entitlement check that can go stale.
- **Gate only at runtime `/mcp`.** Rejected: Free workspaces can mint tokens that always answer `403`, producing unusable credentials and a misleading mint flow; combined with gating `GET`/`DELETE` it also prevents downgraded workspaces from revoking legacy tokens.
- **Gate `GET` and `DELETE` with the same plan check.** Rejected: listing and revoking are cleanup operations for legacy tokens, not a Pro capability. Gating them leaves a downgraded workspace unable to see or remove credentials it can no longer use.
- **Persist the entitlement on the token row at mint time.** Rejected: the stored plan would be stale after a downgrade or upgrade; re-resolving the active plan per request is authoritative and avoids a cache-invalidation path.
- **Check the plan in the MCP handler and repeat the logic in dashboard routes.** Rejected: two copies drift. `isMcpAllowedForPlan` built on `isFreeTierPlan` is the one rule shared by the runtime gate, the settings API and the UI state.
- **Return a JSON-RPC error instead of an HTTP `403`.** Rejected: the plan check is a transport-level authorization boundary that runs before JSON-RPC parsing or dispatch; it must not execute a tool or produce a JSON-RPC result, and the token itself is valid, so no `WWW-Authenticate` challenge is returned.
- **Apply SaaS billing rules to self-hosted.** Rejected: self-hosted resolves `unlimited` and has no SaaS commercial ladder; the exemption preserves existing self-hosted deployments.

## Consequences

- SaaS Free workspaces cannot mint new MCP tokens and valid tokens on `/mcp` receive `403 {"error":"mcp_requires_pro"}` with no tool execution and no `last_used_at` update. Pro and Unlimited keep existing behavior, and self-hosted stays always allowed.
- A Pro-to-Free downgrade is enforced on the next request; no migration, token format change or revocation sweep is required. Tokens stay listable and revocable on Free.
- Settings UI shows a Pro lock notice and a Plan & Usage tab upgrade link instead of the mint form, while legacy tokens remain visible and revocable; older list responses without `mcp_allowed` remain compatible.
- MCP clients on a Free workspace see an HTTP `403` boundary response rather than a JSON-RPC error; the message is actionable through the workspace Plan & Usage tab.
- Future MCP entitlement changes stay local to `isMcpAllowedForPlan` and its callers/tests; adding a new paid capability should follow the same shared-predicate pattern.
- Reconsider if Remote MCP is offered on Free with a metered cap, if tokens become plan-scoped or OAuth-scoped, or if self-hosted gains a commercial billing mode.
