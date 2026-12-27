# Feature: Stateless Remote MCP Server

## Scope

Workspace-scoped remote Model Context Protocol (MCP) access to review data in `mstar-inspector`. External MCP clients connect over stateless Streamable HTTP to `/mcp` with a workspace bearer token and call ten workspace-scoped tools: eight read-only tools (`list_repositories`, `list_pull_requests`, `get_pr_review`, `list_open_findings`, `get_fix_prompt`, `get_quality_insights`, `get_review_rules`, `list_feedback_candidates`) plus two state-changing tools within workspace scope (`record_finding_feedback`, `trigger_rerun`). Every tool carries MCP `2025-03-26` `annotations`. Workspace owners and admins mint, list, and revoke tokens from Workspace Settings; tokens are stored encrypted at rest with a one-way hash for lookup and revoked immediately.

Non-goals:

- No OAuth 2.1 flow, OAuth client registration, or RFC 9728 `/.well-known/oauth-protected-resource` metadata. Authentication is static bearer tokens only (`WWW-Authenticate: Bearer` carries no resource metadata).
- No settings writes or repository mutations; the only state-changing tools are workspace-scoped finding feedback (`record_finding_feedback`) and manual review rerun triggering (`trigger_rerun`).
- No Durable Objects, no MCP session state (`Mcp-Session-Id` is neither issued nor required), and no server-initiated SSE stream (`GET /mcp` returns `405`).
- No new runtime npm dependency: the endpoint is Hono plus Zod (already a project dependency) speaking JSON-RPC 2.0 directly.

## Endpoint and Wrangler routing

- **Endpoint URL:** `POST /mcp` (canonical production URL `https://inspector.mstar.page/mcp`). The trailing-slash boundary `POST /mcp/` runs the exact same handler.
- **Worker mount:** `mcpApp` (`src/mcp/index.ts`) is mounted on the root Worker Hono app (`app.route("/", mcpApp)` in `src/worker/index.ts`) after `opsCommercialApp` and before `trailingSlashRedirect()` and `spaDispatch()`. It is reachable in both SaaS and self-hosted deployments and never falls through to SPA HTML serving or `/dashboard/login`.
- **Wrangler configuration (`wrangler.jsonc`):**
  - Both top-level `assets.run_worker_first` and `env.production.assets.run_worker_first` include `"/mcp*"` (placed after `"/api/ops/*"` and before `"/"`). Requests to `/mcp*` therefore invoke the Worker instead of short-circuiting to static assets.
  - `env.production.routes` includes `{ "pattern": "inspector.mstar.page/mcp*", "zone_name": "mstar.page" }` so the route wins longest-match over the marketing Worker route on `inspector.mstar.page/*`. The route-count comment reflects ten patterns.
  - `containers` configuration is unchanged.
- **No session, CSRF, or cookie coupling on `/mcp`:** `/mcp` does not use dashboard cookies, `sameOriginGuard`, or CSRF checks; it relies solely on `Authorization: Bearer <token>`.

## Authentication and token lifecycle

### Bearer token format and verification

Clients send `Authorization: Bearer msm_<43-char base64url>` (header scheme `Bearer` is case-insensitive; surrounding whitespace is trimmed, and the token itself must contain no whitespace). Minted secrets are `msm_` followed by base64url encoding of 32 cryptographically random bytes.

Every `POST /mcp` request with a well-formed Bearer header re-authenticates from scratch (stateless, no auth cache) after the non-`POST` → `405` boundary check:

1. `Authorization` header missing or malformed → HTTP `401` `{ "error": "unauthorized" }` (checked before `env.DB` and encryption-key checks).
2. `env.DB` is absent, or `DASHBOARD_ENCRYPTION_KEY` (the secretbox master key) is missing/invalid → server configuration error, HTTP `503` with `{ "error": "mcp_unconfigured" }` (not `401`).
3. Compute the SHA-256 hex digest of the presented token and look up `workspace_mcp_tokens` by unique `token_hash` (indexed O(1) lookup).
4. Require a row to exist, `revoked_at` to be `NULL`, and the owning workspace's `deleted_at` to be `NULL`; otherwise reject.
5. Decrypt `secret_enc` with `createSecretbox(DASHBOARD_ENCRYPTION_KEY)` under the row-bound additional authenticated data (AAD) `workspace_mcp_tokens.secret_enc:<id>`. Any decryption failure or mismatch between decrypted plaintext and presented token (checked with a constant-time byte comparison) → reject. Moving ciphertext to another row fails AAD verification.
6. Require the token's `scopes_json` array to include `"read"`; otherwise reject.
7. After the Plan entitlement gate passes (below), best-effort update `last_used_at` when it is unset or at least 60 seconds old (`LAST_USED_THROTTLE_MS = 60_000`); a failed touch write never fails authentication. Rejected `403` requests do not update `last_used_at`.

On success, the authenticated context carries `workspaceId` (from the token row), `tokenId`, and `scopes` (all minted tokens have `scopes: ["read"]`).

### Storage and schema

Migration `0181_workspace_mcp_tokens.sql` creates `workspace_mcp_tokens` with a foreign key `workspace_id -> workspaces(id)` and no seed rows:

| Column | Meaning |
|---|---|
| `id` | UUID primary key (`crypto.randomUUID()`) |
| `workspace_id` | Owning workspace ID; sole source of workspace scope |
| `label` | Human label, trimmed, 1–64 characters |
| `secret_enc` | AES-256-GCM secretbox envelope under AAD `workspace_mcp_tokens.secret_enc:<id>` |
| `token_hash` | SHA-256 hex of the plaintext secret; `UNIQUE` |
| `fingerprint` | Metadata display fingerprint `sha256:<first 12 hex chars of SHA-256>` |
| `scopes_json` | JSON array of scopes; always `["read"]` |
| `created_by`, `created_at` | Creator GitHub login and ISO creation timestamp |
| `last_used_at` | Last successful authentication timestamp (throttled updates), or `NULL` |
| `revoked_at`, `revoked_by` | Revocation timestamp and revoker GitHub login when revoked, else `NULL` |

Index `workspace_mcp_tokens_active` on `(workspace_id, revoked_at, created_at)` supports the active-cap count and active-first listing.

### Active cap, listing, and immediate revocation

- **Active cap:** at most **10** simultaneously active tokens per workspace (`MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE = 10`). Minting uses a conditional `INSERT ... SELECT ... WHERE (SELECT COUNT(*) FROM workspace_mcp_tokens WHERE workspace_id = ? AND revoked_at IS NULL) < 10`, so concurrent mints cannot exceed the cap. An 11th active token fails with `limit_reached` (HTTP `409` from the settings API). Revoked tokens do not count toward the cap.
- **Plaintext shown once:** the plaintext secret is returned only in the successful mint response and the one-time UI reveal. It is never written to logs or stored unencrypted, and subsequent list/read responses never include `secret`, `secret_enc`, or `token_hash`.
- **Metadata listing:** up to 100 rows (`WORKSPACE_MCP_TOKEN_LIST_LIMIT`), active rows first then newest first (`(revoked_at IS NOT NULL) ASC, created_at DESC, rowid DESC`). Each row has only `id`, `label`, `fingerprint`, `scopesJson` (JSON string, e.g. `"[\"read\"]"`), `createdBy`, `createdAt`, `lastUsedAt`, `revokedAt`, `revokedBy`.
- **Immediate revocation:** revocation sets `revoked_at` and `revoked_by` only on an active row matching both `id` and `workspace_id`. Because `/mcp` authenticates on every request and rejects `revoked_at IS NOT NULL`, a revoked token's very next `/mcp` call returns HTTP `401`. Missing, already-revoked, and foreign-workspace token IDs are indistinguishable and return `not_found` (HTTP `404` from the settings API).
- **Workspace deletion:** deleting a workspace invalidates its MCP tokens immediately. Authentication rejects any token whose workspace has `deleted_at` set, and workspace retirement revokes every active token row (`revoked_at` stamped, `revoked_by = 'system:workspace-retired'`).

## Plan entitlement

Remote MCP is a Pro feature on SaaS and is always available on self-hosted deployments. One shared predicate, `isMcpAllowedForPlan(planId, mode)` (`src/dashboard/entitlement.ts`), built on `isFreeTierPlan`, is the only plan check used by the runtime endpoint, the settings API, and the Settings UI: `self-hosted` is always allowed; `saas` is allowed iff the resolved plan is not free (`pro` and `unlimited` allowed, `free`, `null`, and `undefined` denied).

The plan is resolved per request, never stored on the token: `resolveWorkspacePlan(db, workspaceId, mode, { includeAppCaps: false })` returns `unlimited` for `self-hosted` before any database read, otherwise the workspace's active subscription plan or the seeded `free` plan. Because the check runs on every request, a Pro-to-Free downgrade takes effect on the very next `/mcp` call with an already-valid token; no token revocation or redeploy is needed.

- **Runtime gate (`handleMcpRequest` in `src/mcp/index.ts`):** after bearer-token authentication succeeds (authentication is called with `touchLastUsed: false`) and before the request body is read or parsed as JSON-RPC, the handler resolves the active plan and returns HTTP `403` with `Content-Type: application/json; charset=utf-8` and body `{"error":"mcp_requires_pro"}` when `isMcpAllowedForPlan(plan.id, mode)` is false. A rejected request has no `WWW-Authenticate` header, produces no JSON-RPC response, executes no method or tool, and does not update `last_used_at`. Only when the gate passes does `touchWorkspaceMcpTokenLastUsed` refresh `last_used_at` under the existing best-effort 60-second throttle. All ten tools, including the state-changing `record_finding_feedback` and `trigger_rerun`, remain behind this runtime `403` before JSON-RPC parsing or dispatch.
- **Settings API:** `GET /dashboard/:workspaceRef/api/settings/mcp-tokens` (`mcpTokenListRoute`) returns `{ "tokens": ..., "mcp_allowed": boolean, "plan_id": string }` where `mcp_allowed` is `isMcpAllowedForPlan(plan.id, mode)` and `plan_id` is the resolved plan id; it remains open on Free so legacy tokens stay visible. `POST /dashboard/:workspaceRef/api/settings/mcp-tokens` (`mcpTokenCreateRoute`) checks the plan after `canManageApp` and before JSON body parsing or minting, returning `403` `{ "error": "mcp_requires_pro" }` on a disallowed plan and writing no token row. `DELETE /dashboard/:workspaceRef/api/settings/mcp-tokens/:id` (`mcpTokenRevokeRoute`) stays open to `canManageApp` on Free so downgraded workspaces can revoke legacy tokens.
- **Settings UI (`WorkspaceMcpTokensRow`):** reads `mcp_allowed` and `plan_id` from the list response (`mcp_allowed` defaults to allowed when the field is missing or not a boolean, preserving compatibility with older responses). Before the list is loaded, initial entitlement comes from boot (`deploymentMode` and the membership's `planId`); once loaded, the list response wins. When `mcp_allowed === false` (including SaaS Free boot on first render), it renders the Pro lock notice and an upgrade link to the workspace Plan & Usage tab (`${apiBase()}/settings?tab=plan-usage`) instead of the mint form, while still listing legacy tokens and allowing Revoke. A `403 mcp_requires_pro` from minting maps to the Pro-required error copy rather than the generic mint failure.

## HTTP behavior of `/mcp`

Precedence: unknown `/mcp/*` subpaths other than `/mcp/` return `404` first; on `/mcp` and `/mcp/`, `handleMcpBoundary` returns `405` for any non-`POST` method before authentication, then `handleMcpRequest` checks Bearer header syntax (`401`), `env.DB` and encryption-key configuration (`503`), token validity (`401`), the workspace plan entitlement (`403`), and finally the JSON-RPC payload.

| Request | HTTP status | Headers / body |
|---|---|---|
| Non-`POST` method (`GET`, `DELETE`, `PUT`, `PATCH`, `OPTIONS`, …) on `/mcp` or `/mcp/` (regardless of token) | `405` | `Allow: POST`, `Content-Type: application/json; charset=utf-8`, body `{"error":"method_not_allowed"}` (never reaches authentication or the JSON-RPC handler) |
| `POST /mcp` or `POST /mcp/` with missing or malformed `Authorization: Bearer` header | `401` | `WWW-Authenticate: Bearer`, `Content-Type: application/json; charset=utf-8`, body `{"error":"unauthorized"}` |
| `POST /mcp` or `POST /mcp/` with a well-formed Bearer header when `env.DB` is absent or `DASHBOARD_ENCRYPTION_KEY` is missing/invalid (regardless of whether the token itself is valid) | `503` | `Content-Type: application/json; charset=utf-8`, body `{"error":"mcp_unconfigured"}` |
| `POST /mcp` or `POST /mcp/` with a well-formed Bearer header on a configured server when the token is unknown, revoked, fails decrypt/plaintext match, or lacks `read` scope | `401` | `WWW-Authenticate: Bearer`, `Content-Type: application/json; charset=utf-8`, body `{"error":"unauthorized"}` |
| `POST /mcp` or `POST /mcp/` with a valid token on a configured SaaS deployment whose workspace plan is Free (`free`, including after a Pro-to-Free downgrade) | `403` | `Content-Type: application/json; charset=utf-8`, body `{"error":"mcp_requires_pro"}` — no `WWW-Authenticate` header; checked after token validity and before JSON-RPC payload parsing/dispatch; no tool executes and `last_used_at` is not updated |
| `POST /mcp` or `POST /mcp/` with valid token on an allowed plan (`self-hosted`, or SaaS `pro`/`unlimited`) and JSON-RPC payload | `200` (or `202` for any valid notification without `id`) | `200`: `Content-Type: application/json; charset=utf-8`, JSON-RPC 2.0 response object; `202`: empty body |
| Any method on unknown `/mcp/*` subpath (other than `/mcp/` itself) | `404` | `Content-Type: application/json; charset=utf-8`, body `{"error":"not_found"}` — never `spaDispatch` or login redirect |

`/mcp` never responds `302 /dashboard/login` and never rejects with a CSRF `403`.

## MCP protocol (`2025-03-26`)

The server implements stateless **Streamable HTTP** transport at protocol version `2025-03-26` over **JSON-RPC 2.0**. Every request is independent: there is no `initialize`-bound session, no session header requirement, and batch arrays are not supported (a JSON array or other non-object body returns `-32600`).

Supported JSON-RPC methods on `POST /mcp` (all require HTTP-level bearer authentication first):

| Method | Params | Result / behavior |
|---|---|---|
| `initialize` | Any object (`protocolVersion` is not negotiated down) | `result: { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} }, "serverInfo": { "name": "mstar-inspector", "version": APP_VERSION } }` where `APP_VERSION` comes from `src/version.ts` |
| `notifications/initialized` | Notification without `id` | HTTP `202` with empty body (no JSON-RPC response object, never an error) |
| `notifications/initialized` (sent with `id`) | Any | `result: {}` |
| `ping` | Any | `result: {}` |
| `tools/list` | Any | `result: { "tools": [...] }` listing exactly the 10 tools below in order, each `{ name, description, inputSchema, annotations }` where `annotations` is `{ readOnlyHint, destructiveHint, idempotentHint, openWorldHint }` (all four booleans) |
| `tools/call` | `{ name: string, arguments?: object }` | Success: `result: { content: [{ type: "text", text: JSON.stringify(payload) }] }` (no `isError` field, or falsy). Failure: HTTP `200` `result` with `content: [{ type: "text", text: <message> }]` and `isError: true`. |

Annotation matrix emitted by `tools/list`:

| Tools | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
|---|---|---|---|---|
| `list_repositories`, `list_pull_requests`, `get_pr_review`, `list_open_findings`, `get_fix_prompt`, `get_quality_insights`, `get_review_rules`, `list_feedback_candidates` | `true` | `false` | `true` | `false` |
| `record_finding_feedback` | `false` | `false` | `true` | `false` |
| `trigger_rerun` | `false` | `false` | `false` | `true` |

Error handling rules:

- Malformed JSON body → HTTP `200` with `{ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } }`.
- Non-object JSON (including batch arrays) or invalid `id` type (allowed: string, finite number, `null`) → `-32600` `"Invalid Request"` with `id: null` and HTTP `200`.
- Missing/wrong `jsonrpc` (`!== "2.0"`), missing or blank `method` → `-32600` `"Invalid Request"` with the valid echoed `id` (or `null` if absent) and HTTP `200`.
- Unknown `method` → `-32601` `"Method not found: <method>"`.
- `tools/call` with missing `params` or non-string `params.name` → `-32602` `"Invalid params: tool name is required"`.
- Unknown tool `name` → `-32602` `"Unknown tool: <name>"`.
- Non-object `params.arguments` (when present and non-null) → tool result with `isError: true` and text `"Invalid arguments: arguments must be an object"`.
- Zod argument validation failure or thrown tool error → HTTP `200` `result` with `isError: true` and a descriptive text message (`Invalid arguments: <field>: <issue>` for Zod errors); the underlying query is not executed for validation failures. Internal errors never produce an HTTP `500` from `tools/call`.
- The JSON-RPC `id` (string, number, or `null`) is echoed unchanged in responses that carry one.

## Workspace isolation and response data safety

- **Token-bound `workspace_id` only:** `McpToolContext` is `{ db, workspaceId: auth.workspaceId, tokenId: auth.tokenId, env: c.env, waitUntil? }` built from the authenticated token row (`waitUntil` is a best-effort wrapper around `c.executionCtx.waitUntil`, `undefined` when the execution context is unavailable). Tool schemas expose no `workspaceId`, `workspace`, `tenant`, or similar parameter; a caller cannot select or override a workspace through tool arguments.
- **SQL-level scoping on every tool:** every query filters `review_targets` (`t`) on `t.workspace_id = ?1 AND t.deleted_at IS NULL` and joins child tables (`pull_requests p`, `reviews r`, `review_findings rf`) through `target_id`. Soft-deleted (`deleted_at` set) targets and other workspaces' targets are excluded everywhere. `pull_requests`, `reviews`, and `review_findings` have no `workspace_id` column of their own, so isolation is enforced exclusively through this live-target join.
- **No cross-workspace existence disclosure:** `get_pr_review` and `get_fix_prompt` return not-found payloads (`{ "found": false }` and `{ "prompt": null, "pr": null }`) for foreign-workspace or deleted-target PRs, identical to nonexistent PRs. Token revocation in the settings API is likewise scoped by `workspace_id` and returns `404` for foreign IDs. Tokens belonging to a deleted workspace are rejected at authentication (`401`), and deleting a workspace revokes its active tokens.
- **Zero internal RP fields:** no MCP tool response or settings response exposes internal billing/accounting fields such as `rp_per_credit`, `rpPerCredit`, `cost_rp`, or any `rp_*` key. Raw internal blobs (`original_json`) and storage secrets (`secret_enc`, `token_hash`) are never returned. `get_quality_insights` exposes cost figures only as `*_credit_micros` fields from `quality_metrics`.
- **Feedback attribution is token-derived:** `record_finding_feedback` always writes with `workspaceId: ctx.workspaceId` and `actor: "mcp:<tokenId>"` (recorded as `created_by` and `updated_by`); workspace and actor are never taken from tool arguments. Findings in foreign workspaces, deleted targets, or unknown IDs return `isError: true` with no row written.
- **Rerun isolation:** `trigger_rerun` resolves the live PR ledger row strictly within `ctx.workspaceId` (`review_targets.workspace_id` and `deleted_at IS NULL`); a foreign-workspace, deleted-target, or unknown PR returns `not_found` and never enqueues or mutates state. The `mcp:<tokenId>` attribution is passed to `handleReviewJob` as `manualRerunRequestedBy`.

## Tools reference

`tools/list` returns these ten tools in this exact order, each with the `annotations` object from the matrix above. The eight read-only tools never mutate state (apart from the transport's throttled `last_used_at` touch on authentication); `record_finding_feedback` and `trigger_rerun` change state only within the authenticated workspace.

### Finding object shape (shared)

`get_pr_review` (`findings` array) and `list_open_findings` return finding objects with these fields:

| Field | Type | Notes |
|---|---|---|
| `id` | string | Finding row ID |
| `owner`, `repo` | string | Repository coordinates |
| `prNumber` | number | Pull request number |
| `findingId` | string | Finding identifier within the review |
| `mergeClass` | string \| null | `must-fix`, `should-fix`, `may-fix`, or `nit` (read from `original_json.mergeClass`) |
| `severity` | string \| null | Mirrors `mergeClass` |
| `title`, `filePath`, `body` | string \| null | Extracted from `original_json` |
| `lineStart` | number \| null | Start line extracted from `original_json` |
| `state` | string | Finding lifecycle state (`open` in open-only queries) |
| `firstSeenRound`, `lastSeenRound` | number | Review rounds where the finding appeared |
| `createdAt` | string | ISO 8601 timestamp derived from `created_ms` |

### 1. `list_repositories`

List live repositories reviewed in the authenticated workspace (`review_targets` where `workspace_id` matches and `deleted_at IS NULL`, ordered by `created_at DESC, id DESC`).

- **Parameters:**
  - `limit` (integer, optional, 1–100, default `50`)
- **Response payload:**
  ```json
  {
    "repositories": [
      {
        "id": "target-uuid",
        "name": "mstar-inspector",
        "owner": "org",
        "repo": "mstar-inspector",
        "reviewEnabled": true,
        "reviewLevel": "standard",
        "createdAt": "2026-01-01T00:00:00.000Z"
      }
    ]
  }
  ```
  `owner` and `repo` are projected from `review_targets.repo_owner` and `review_targets.repo_name` (either may be `null` for legacy rows without identity); `reviewEnabled` is a boolean. Internal application/config columns are omitted.

### 2. `list_pull_requests`

List tracked pull requests belonging to live targets in the authenticated workspace (direct SQL over `pull_requests` joined to `review_targets`), ordered by `last_seen_at DESC, pr_number DESC`.

- **Parameters:**
  - `owner` (string, optional, non-empty) — filters `p.owner`; works with or without `repo`.
  - `repo` (string, optional, non-empty) — filters `p.repo`; works with or without `owner`.
  - `limit` (integer, optional, 1–100, default `30`) — applied as SQL `LIMIT`.
- **Response payload:**
  ```json
  {
    "pull_requests": [
      {
        "owner": "org",
        "repo": "mstar-inspector",
        "prNumber": 123,
        "title": "Fix retry budget",
        "state": "open",
        "headSha": "0123456789abcdef",
        "lastSeenAt": "2026-12-01T12:00:00.000Z",
        "latestVerdict": "approve",
        "latestReviewedAt": "2026-12-01T12:05:00.000Z"
      }
    ]
  }
  ```
  `title` and `headSha` may be `null`; `latestVerdict` and `latestReviewedAt` are `null` when the PR has no review yet (the latest review is picked by `reviewed_at DESC, rowid DESC`).

### 3. `get_pr_review`

Read one pull request's head summary, recent review rounds, and open findings within the authenticated workspace.

- **Parameters:**
  - `owner` (string, required, non-empty)
  - `repo` (string, required, non-empty)
  - `prNumber` (integer, required, >= 1)
- **Response payload:**
  - When the PR is not visible in the authenticated workspace (nonexistent, foreign workspace, or deleted target): `{ "found": false }`.
  - Otherwise:
    ```json
    {
      "found": true,
      "owner": "org",
      "repo": "mstar-inspector",
      "prNumber": 123,
      "title": "Fix retry budget",
      "state": "open",
      "headSha": "0123456789abcdef",
      "latestReview": {
        "id": "review-uuid",
        "verdict": "request_changes",
        "summaryMd": "Summary markdown",
        "reviewedAt": "2026-12-01T12:05:00.000Z",
        "headSha": "0123456789abcdef",
        "round": 2
      },
      "reviews": [],
      "findings": [],
      "round": 2
    }
    ```
    - `reviews`: up to 20 newest reviews (`reviewed_at DESC, rowid DESC`), each `{ id, verdict, summaryMd, reviewedAt, headSha, round }` (`summaryMd` may be `null`; `round` uses `COALESCE(r.round, ROW_NUMBER() OVER (ORDER BY reviewed_at ASC, rowid ASC))`).
    - `latestReview`: `reviews[0]` or `null`; `round` is `latestReview.round` or `null`.
    - `findings`: up to 100 open findings (`rf.state = 'open'`, `created_ms DESC, rowid DESC`) in the shared Finding object shape. Raw `original_json` is never returned.

### 4. `list_open_findings`

List open review findings across live targets in the authenticated workspace (`review_findings rf` JOIN `review_targets t`, `rf.state = 'open'`, `t.deleted_at IS NULL`, `t.workspace_id` from token).

- **Parameters:**
  - `owner` (string, optional, non-empty) — filters `rf.owner`.
  - `repo` (string, optional, non-empty) — filters `rf.repo`.
  - `prNumber` (integer, optional, >= 1) — filters `rf.pr_number`.
  - `mergeClass` (string enum, optional): one of `"must-fix"`, `"should-fix"`, `"may-fix"`, `"nit"` — filters `json_extract(rf.original_json, '$.mergeClass')`.
  - `limit` (integer, optional, 1–100, default `50`).
  - Results are ordered by `rf.created_ms DESC, rf.rowid DESC`.
- **Response payload:** `{ "findings": [ /* shared Finding objects */ ] }`.

### 5. `get_fix_prompt`

Build a deterministic agent fix prompt from one pull request's open findings, reusing `buildAgentFixPrompt` (`src/pipeline/fix-prompt.ts`).

- **Parameters:**
  - `owner` (string, required, non-empty)
  - `repo` (string, required, non-empty)
  - `prNumber` (integer, required, >= 1)
  - `includeNit` (boolean, optional, default `false`) — pass `true` to include `nit` findings.
  - `maxChars` (integer, optional, 1–`65536`) — prompt character budget, clamped to `GITHUB_COMMENT_MAX_CHARS` (`65,536`).
- **Behavior:**
  - Looks up the PR within live workspace targets; if not found, returns `{ "prompt": null, "pr": null }`.
  - Loads only open findings for that workspace-scoped PR and explicitly maps camelCase `original_json` (`filePath`, `lineStart`, `lineEnd`, `mergeClass`, `category`, `title`, `body`) to the `ReviewFinding` shape (`file_path`, `line_start`, `line_end`, `mergeClass`, `category`, `title`, `body`) consumed by `buildAgentFixPrompt`. Rows that fail JSON parse or lack a valid `mergeClass`, non-blank `title`, or non-blank `body` are skipped.
  - Passes `{ pr: { owner, repo, prNumber, headSha }, findings, includeNit, maxChars }` to `buildAgentFixPrompt`. `headSha` falls back to `""` if the stored PR head SHA is `null`.
- **Response payload:** `{ "prompt": string | null, "pr": { "owner": string, "repo": string, "prNumber": number, "headSha": string } | null }`. `prompt` is `null` when there are no actionable findings (or only excluded `nit` items).

### 6. `get_quality_insights`

Read workspace-level review quality metrics and trends, reusing `createInsightsStore` with scope `{ kind: "workspace", workspaceId, windowDays, repo, includeRepos: true }`.

- **Parameters:**
  - `windowDays` (integer, optional, 1–90, default `30`) — also passed through `clampWindow`.
  - `repo` (string, optional, pattern `^[^/\s]+/[^/\s]+$`, i.e. `"owner/repo"`) — restricts metrics to one repository in the workspace.
- **Response payload** (snake_case summary shape matching dashboard insights serialization):

  ```json
  {
    "window_days": 30,
    "reviews_total": 42,
    "findings_by_severity": [],
    "verdict_distribution": [],
    "weekly_trend": [],
    "daily_trend": [],
    "findings_distribution": [],
    "repos": [],
    "quality_metrics": {}
  }
  ```

  - Top-level keys: `window_days`, optional `repo` (echoed only when the `repo` argument was provided), `reviews_total`, `findings_by_severity`, `verdict_distribution`, `weekly_trend`, `daily_trend`, `findings_distribution`, `repos`, `quality_metrics`.
  - `quality_metrics` contains finding/addressed/dismissal counts and rates, per-`mergeClass` counts (`by_merge_class`), verification/recheck counters and `unverifiable_by_reason`, `top_categories`, `hotspot_files`, `total_credit_micros`, `cost_per_addressed_finding_micros`, and per-bot `by_bot` aggregates with credit-micros costs. It contains zero internal RP fields.

### 7. `get_review_rules`

Read the workspace's default review rules, or one live repository target's effective rules, defaults, and overrides. Reuses `readWorkspaceReviewRules` and `readTargetReviewRules` (`src/store/review-rules-policy.ts`).

- **Annotations:** `{ "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }`.
- **Parameters:**
  - `owner` (string, optional, non-empty) — requires `repo`; providing only one of the pair is a Zod validation error (`owner and repo must be provided together`).
  - `repo` (string, optional, non-empty) — requires `owner`.
- **Response payload:**
  - With no arguments: `{ "scope": "workspace", "workspace": { "customRules": "", "pathIgnoreGlobs": [], "targetBranches": [], "outputLanguage": "auto" } }` (stored invalid or absent fields fall back to safe defaults).
  - With `owner` and `repo`: resolves the unique live target (`review_targets` where `workspace_id` matches the token workspace and `deleted_at IS NULL`) and returns:
    ```json
    {
      "scope": "target",
      "target": { "id": "target-uuid", "owner": "org", "repo": "mstar-inspector" },
      "effective": { "customRules": "", "pathIgnoreGlobs": [], "targetBranches": [], "outputLanguage": "auto" },
      "defaults": { "customRules": "", "pathIgnoreGlobs": [], "targetBranches": [], "outputLanguage": "auto" },
      "overrides": { "customRules": false, "pathIgnoreGlobs": false, "targetBranches": false, "outputLanguage": false }
    }
    ```
    `overrides` flags which fields are explicitly set on the target (a `false` field inherits `defaults`); `effective` is the resolved rule set.
- **Errors:** missing, soft-deleted, or foreign-workspace target → `isError: true` with `Target not found: <owner>/<repo>`; more than one live target with the same `owner`/`repo` in the workspace → `isError: true` with `Ambiguous target: <owner>/<repo>; use a unique repository`.

### 8. `record_finding_feedback`

Record or update reviewer feedback on one review finding in the authenticated workspace. Reuses `recordFindingFeedback` (`src/store/finding-feedback.ts`).

- **Annotations:** `{ "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }`.
- **Parameters:**
  - `reviewFindingId` (string, required, non-empty) — `review_findings.id` within a live target of the token workspace.
  - `signal` (string enum, required) — one of `"helpful"`, `"false_positive"`, `"intentional"`, `"noisy_style"`.
  - `note` (string, optional, max 500 characters; trimmed, blank becomes `null`).
- **Behavior:**
  - The finding is resolved inside `ctx.workspaceId` with live target and live workspace checks; foreign-workspace, deleted-target, or unknown finding IDs return `isError: true` with `Finding not found` and write nothing.
  - Writes `finding_feedback` with `workspaceId: ctx.workspaceId`, `actor: "mcp:<tokenId>"` as both `created_by` and `updated_by`, and snapshots of the finding's `category`, `filePath`, and `mergeClass`. Re-recording feedback for the same `(workspace_id, review_finding_id)` upserts in place (idempotent): the original row `id`, `created_by`, and `created_at` are preserved while `signal`, `note`, `updated_by`, and `updated_at` update. Tool arguments cannot override workspace or actor.
- **Response payload:** `{ "recorded": true, "feedback": FindingFeedbackRow }`, where `FindingFeedbackRow` has `id`, `workspaceId`, `targetId`, `reviewFindingId`, `owner`, `repo`, `prNumber`, `findingId`, `signal`, `note`, `category`, `filePath`, `mergeClass`, `createdBy`, `createdAt`, `updatedBy`, `updatedAt`, `promotedAt`, `promotedKind`, `promotedValue`, `promotedScope`.
- **Errors:** invalid `signal` or over-long `note` fails Zod validation (`isError: true`, no write); store-level `invalid` returns `isError: true` with the validation message and no write; `not_found` returns `isError: true` with `Finding not found` and no write.

### 9. `list_feedback_candidates`

List unpromoted negative finding-feedback promotion candidates (path-ignore and custom-rule) scoped to the authenticated workspace, or to one unique live target. Reuses `listFeedbackPromotionCandidates` (`src/store/finding-feedback.ts`).

- **Annotations:** `{ "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }`.
- **Parameters:**
  - `owner` (string, optional, non-empty) — requires `repo`; half-provided pairs are rejected by Zod (`owner and repo must be provided together`).
  - `repo` (string, optional, non-empty) — requires `owner`.
  - `limit` (integer, optional, 1–100) — maximum candidates per kind; the store clamps it to 1–50 (default 20).
- **Behavior:** considers only feedback rows in the token workspace with `promoted_at IS NULL` and `signal IN ('false_positive','noisy_style','intentional')`; when `owner` and `repo` are supplied, resolves the unique live target (missing, deleted, foreign, or ambiguous target → `isError: true`, same messages as `get_review_rules`) and filters to that target.
- **Response payload:**
  ```json
  {
    "pathIgnore": [
      { "kind": "path_ignore", "key": "src/app.ts", "filePath": "src/app.ts", "count": 1, "feedbackIds": ["fb-id"], "signals": ["false_positive"] }
    ],
    "customRule": [
      { "kind": "custom_rule", "key": "bug|must-fix", "category": "bug", "mergeClass": "must-fix", "count": 1, "feedbackIds": ["fb-id"], "sampleNotes": ["note"], "draftRuleText": "..." }
    ]
  }
  ```
  Candidates are sorted by `count DESC` then `key ASC`, and each array is truncated to the clamped limit. Foreign-workspace feedback rows and IDs never appear.

### 10. `trigger_rerun`

Trigger a manual review rerun for the current head of a pull request in the authenticated workspace, mirroring the dashboard rerun guards before invoking `handleReviewJob` (`src/mcp/rerun.ts`).

- **Annotations:** `{ "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true }`.
- **Parameters:**
  - `owner` (string, required, non-empty)
  - `repo` (string, required, non-empty)
  - `prNumber` (integer, required, >= 1)
  - `targetId` (string, optional, non-empty) — disambiguates a PR tracked by multiple live targets in the workspace.
- **Billing disclosure (OD-W6):** the tool description states that a fresh model execution is billed normally (same metering as a manual rerun, no billing bypass), and that there is no new model charge when a run is already in progress (`already_running`), when a guard refuses before enqueue, or when the request is handed off to recovery.
- **Guard order (all failures return a structured `{ "ok": false, "reason": ... }` payload, enqueue zero review jobs, and take no manual-rerun claim or state transition; `selectReviewBot` refusals additionally record the standard refusal bookkeeping — a `review_failures` row and diagnostic events — through `handleReviewJob`, matching the dashboard rerun route):**
  1. **Workspace-scoped live PR ledger row:** joins `pull_requests` to `review_targets` on `target_id` with `t.workspace_id = ctx.workspaceId` and `t.deleted_at IS NULL` (plus `p.target_id = targetId` when supplied). No row → `not_found`; multiple rows without `targetId` → `ambiguous`; `head_sha` null or blank → `no_head`.
  2. **Live target:** `createTargetsStore.getInWorkspace(ctx.workspaceId, targetId)`; missing → `not_found`.
  3. **Live app:** `createReviewBotsStore.getAppById(target.app_id)`; missing or `deleted_at !== null` → `no_app`.
  4. **Installation:** live (`removed_at IS NULL`) workspace-visible installation matching the PR owner login (case-insensitive), else the single visible installation, else — when the workspace owns the app — an owner-matching owned installation or the single owned installation; none resolved → `no_installation`.
  5. **Pauses:** `app.review_enabled === 0` → `operational_paused`; effective target settings `reviewEnabled === false` → `business_paused`.
  6. **Global flag:** `review_global` must be enabled (flag read failure treated as disabled) → `review_global_off`.
  7. **Review bot entitlement/plan:** `selectReviewBot` with the deployment mode and effective review level (or default level); a refusal becomes a `DeliveryRefusal`, and a thrown check becomes `entitlement-unreadable`.
  8. **Unconfigured bindings:** missing `REVIEW_QUEUE`, `PR_COORDINATOR`, or `IDEMPOTENCY_KV` → `unconfigured` before any handler call or queue send.
- **Execution:** calls `handleReviewJob` with payload `{ installation_id, owner, repo, pr_number, head_sha, action: "manual_rerun", triggered_by: "manual_rerun", rerun_request_id: <fresh UUID>, botRef: { appId, botId }, targetId }` and deps `manualRerunRequestedBy: "mcp:<tokenId>"` (plus `waitUntil` from `McpToolContext` when available).
- **Outcomes:**
  - `{ "ok": true, "status": "starting", "rerunRequestId": "<uuid>", "headSha": "...", "targetId": "..." }` — job enqueued.
  - `{ "ok": true, "status": "already_running", "headSha": "...", "targetId": "..." }` — an active manual rerun claim exists for the same head; nothing enqueued or claimed.
  - `{ "ok": false, "reason": "<reason>", "headSha": "...", "targetId": "..." }` — `targetId` is included once the ledger row resolves; `headSha` is included once a non-blank head is resolved (omitted on `no_head`). `reason` is one of the guard reasons above, `retry` (handler threw or returned a retry outcome; the claim is released), or a delivery refusal string (`deliveryRefusalReason(refusal)` or the skipped outcome reason, e.g. `this app has no review bot available for this repository yet`, the plan/bot quota reasons, `the review target's plan does not include the shared bot`, or `this delivery could not be checked against the workspace's plan`).

## Workspace settings API (browser session)

These routes live on `dashboardApp` (`src/dashboard/index.ts`) under the dashboard prefix, wrapped in `workspaceOnly`, and use dashboard session cookies plus standard dashboard CSRF/origin protections (unlike `/mcp`). All three require:

- Resolvable workspace tenant (`workspaceOnly`; otherwise falls through).
- Authenticated dashboard session via `requireMember`: unauthenticated requests receive HTTP `302` redirect to `/dashboard/login` (not `401`).
- Valid workspace membership/tenant scope: unknown or inaccessible workspace returns HTTP `404` via `tenantNotFound`.
- Workspace owner or admin role via `canManageApp(member.scope)`: plain members receive HTTP `403` with `{ "error": "forbidden" }` on all three routes (including `GET`).

Base path: `/dashboard/:workspaceRef/api/settings/mcp-tokens` (metadata type below is `WorkspaceMcpTokenMetadata`).

| Route | Success | Error responses |
|---|---|---|
| `GET /dashboard/:workspaceRef/api/settings/mcp-tokens` | `200` `{ "tokens": WorkspaceMcpTokenMetadata[], "mcp_allowed": boolean, "plan_id": string }` — metadata only, up to 100 rows; `mcp_allowed` is `isMcpAllowedForPlan(plan.id, mode)` and `plan_id` is the resolved plan id (`free`, `pro`, or `unlimited`); remains available on SaaS Free so legacy tokens can be listed | `302` login, `403` `{ "error": "forbidden" }` (member), `404` unknown workspace |
| `POST /dashboard/:workspaceRef/api/settings/mcp-tokens` | `201` `{ "token": WorkspaceMcpTokenMetadata, "secret": "msm_..." }` — `secret` returned exactly once here | SaaS Free (disallowed plan) → `403` `{ "error": "mcp_requires_pro" }` (checked after `canManageApp` and before JSON body parsing/minting; no token row is written); Malformed JSON body → `400` `{ "error": "invalid_json" }`; `label` not string or trimmed length outside 1–64 → `400` `{ "error": "invalid_label" }`; 10 active tokens → `409` `{ "error": "mcp_token_limit_reached" }`; encryption key unconfigured → `503` `{ "error": "mcp_unconfigured" }`; plus common `302`/`403`/`404` |
| `DELETE /dashboard/:workspaceRef/api/settings/mcp-tokens/:id` | `200` `{ "token": WorkspaceMcpTokenMetadata }` (returned metadata has `revokedAt` and `revokedBy` set); token immediately rejected at `/mcp`; remains allowed on SaaS Free so legacy tokens can be revoked | `:id` not matching UUID pattern → `400` `{ "error": "invalid_token_id" }`; unknown, already-revoked, or other-workspace `:id` → `404` `{ "error": "mcp_token_not_found" }`; plus common `302`/`403`/`404` |

`WorkspaceMcpTokenMetadata` fields: `id`, `label`, `fingerprint`, `scopesJson` (stringified JSON array such as `"[\"read\"]"`), `createdBy`, `createdAt`, `lastUsedAt` (`string | null`), `revokedAt` (`string | null`), `revokedBy` (`string | null`). `secret_enc`, `token_hash`, and plaintext are never part of this type.

## Workspace Settings UI surface

On the SPA Workspace Settings page (`WorkspaceSettingsPage.tsx`), the `?tab=configuration` tab's `workspace-configuration-rows` section renders `<WorkspaceMcpTokensRow locale={boot.locale} workspaceRef={ref} />` immediately after `WorkspaceBotPrPolicyRow`, inside the existing `canManage` (owner/admin) gate. Plain members never see or fetch the MCP management block (they see the page's existing settings permission notice).

For owner/admin users, the block (`data-slot="settings-row"`, `data-setting="workspace-mcp-tokens"`, Atelier Stream components and tokens) provides:

- **Endpoint URL:** displays `${window.location.origin}/mcp` with a Copy button and a bearer-auth hint (`Authorization: Bearer <token>`).
- **Honest clipboard feedback:** checks `navigator.clipboard.writeText` availability and wraps writes in `try/catch`. A button shows `Copied` only when `writeText` resolves; on rejection or a missing Clipboard API, any prior `Copied` state is cleared and an inline alert (`mcpTokensCopyFailed`) tells the user to select and copy manually. It never shows a false `Copied`.
- **Mint form (when allowed):** rendered when entitlement is known and allowed — from the loaded list once loaded (reporting `mcp_allowed !== false`), or before loading from boot (`deploymentMode === "self-hosted"` or a SaaS membership whose `planId !== "free"`); when neither source knows entitlement, neither form nor lock renders until the list loads. Label input (`maxLength` 64, trimmed 1–64 validation) and Create button posting to `/dashboard/:workspaceRef/api/settings/mcp-tokens` (`postJson` via workspace API base). `409 mcp_token_limit_reached` maps to a dedicated limit message; `403 mcp_requires_pro` maps to `workspace.mcpTokensRequiresPro`; other failures show a mint-failed error.
- **Pro lock state:** when the list GET reports `mcp_allowed === false`, or before loading when boot shows a SaaS workspace whose matching membership (`slug` or `id`) has `planId === "free"`, the block renders a Pro lock notice (`data-slot="mcp-token-pro-lock"`, copy `workspace.mcpTokensProLockNotice`) with an upgrade link to `${apiBase()}/settings?tab=plan-usage` (client navigation via `spaClick`, label `workspace.mcpTokensUpgradeAction`), hides the mint form, and keeps the legacy token list and its Revoke action working. When `mcp_allowed` is missing or not a boolean in a loaded list (legacy response), the loaded list treats MCP as allowed and shows the mint form.
- **One-time secret reveal:** after a `201` mint, shows the plaintext secret in a `<code>` element with a Copy button, a "shown only once" notice, and a Dismiss button, and automatically refreshes the token list. Dismissing removes the plaintext from UI state; it cannot be retrieved again.
- **Metadata list and revoke:** loaded via explicit **Load tokens** / **Refresh** buttons (plus automatic refresh after mint) — the list GET is intentionally not fired on configuration-tab mount so existing configuration-tab fetch-sequence contracts stay intact. Loading, load-failed + Retry, and empty states are explicit. Each row shows label, fingerprint, scopes (parsed from `scopes` or `scopesJson`), created timestamp, last-used timestamp (or `Never`), and an Active/Revoked `StatusBadge`. Active rows offer an inline two-step **Revoke → Confirm revoke / Cancel** flow calling `DELETE` (with manual redirect handling to `/dashboard/login` on unauthenticated redirect); a failed DELETE leaves the row active and shows an error alert, while a successful DELETE updates the row from the returned `{ token }`.
- **i18n:** all UI strings come from paired `workspace.mcpTokens*` keys in `src/i18n/en.ts` and `src/i18n/zh-CN.ts` (bidirectional key parity verified by `tests/i18n/i18n.test.ts`), including `mcpTokensProLockNotice`, `mcpTokensUpgradeAction`, and `mcpTokensRequiresPro`, switching locale without losing loaded token state.

## Client setup examples

Prerequisites:

1. Sign in to the dashboard as a workspace **owner** or **admin**, open **Workspace Settings → Configuration**, find **MCP access tokens**, create a token with a descriptive label (e.g. `Claude Code laptop`), and copy the `msm_...` secret from the one-time reveal.
2. Use your deployment origin as `<origin>` (SaaS production: `https://inspector.mstar.page`) and append `/mcp`.
3. Keep the token secret out of committed config files: prefer environment variable references or user-level config where supported. The token is scoped to one workspace: it grants the eight read-only tools plus workspace-scoped `record_finding_feedback` and `trigger_rerun`; mint separate tokens per client/machine so each can be revoked independently.

### Claude Code

CLI registration (streamable HTTP transport with an Authorization header):

```bash
export MSTAR_MCP_TOKEN="msm_REPLACE_WITH_YOUR_TOKEN"
claude mcp add --transport http mstar-inspector "https://inspector.mstar.page/mcp" \
  --header "Authorization: Bearer ${MSTAR_MCP_TOKEN}"
```

Or a project/user `.mcp.json` entry (Claude Code expands `${ENV_VAR}` references from the environment):

```json
{
  "mcpServers": {
    "mstar-inspector": {
      "type": "http",
      "url": "https://inspector.mstar.page/mcp",
      "headers": {
        "Authorization": "Bearer ${MSTAR_MCP_TOKEN}"
      }
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project). Cursor supports `${env:VAR}` interpolation from environment variables:

```json
{
  "mcpServers": {
    "mstar-inspector": {
      "url": "https://inspector.mstar.page/mcp",
      "headers": {
        "Authorization": "Bearer ${env:MSTAR_MCP_TOKEN}"
      }
    }
  }
}
```

After saving, reload MCP servers in Cursor Settings and verify that the ten `mstar-inspector` tools appear.

### Google Antigravity

Edit `mcp_config.json` (`~/.gemini/config/mcp_config.json` globally, or open **Agent → Manage MCP Servers / Customizations → Open `mcp_config.json`** in Antigravity). Antigravity uses `serverUrl` for Streamable HTTP endpoints and `headers` for static headers:

```json
{
  "mcpServers": {
    "mstar-inspector": {
      "serverUrl": "https://inspector.mstar.page/mcp",
      "headers": {
        "Authorization": "Bearer ${MSTAR_MCP_TOKEN}"
      }
    }
  }
}
```

Save the file and refresh/restart MCP servers from the Antigravity MCP manager so the new server is connected.

### OMP

Add an HTTP MCP server entry to OMP's `mcp.json` (`~/.omp/agent/mcp.json` for user-level configuration, or a project-level `mcp.json` merged into the session). OMP HTTP entries use `"type": "http"`, `"url"`, and `"headers"`:

```json
{
  "mcpServers": {
    "mstar-inspector": {
      "type": "http",
      "url": "https://inspector.mstar.page/mcp",
      "headers": {
        "Authorization": "Bearer ${MSTAR_MCP_TOKEN}"
      }
    }
  }
}
```

With `export MSTAR_MCP_TOKEN="msm_..."` in the environment before launching `omp`, start a new `omp` session and confirm the `mstar-inspector` tools are available. (If a given client version does not interpolate environment variables in headers, paste the literal `Bearer msm_...` value into a user-level config file only, never a committed project file.)

## Operational and security notes

- **Transport security:** always use `https://` endpoints outside local development; bearer tokens grant read access to all review data in their workspace and allow recording finding feedback and triggering manual review reruns within that workspace (subject to the Pro entitlement gate and live rerun guards).
- **Revocation procedure:** revoke from Workspace Settings (`DELETE` under the hood) — no restart or redeploy is needed, and subsequent requests with that token immediately fail with `401` and `WWW-Authenticate: Bearer`.
- **Loss of plaintext:** a lost token cannot be recovered because only ciphertext and SHA-256 hash are stored; mint a replacement token and revoke the old one.
- **Troubleshooting `401` vs `503`:** on `POST /mcp`, `401` (always with `WWW-Authenticate: Bearer`) means the Bearer header is missing/malformed or — on a configured server — the token is unknown, revoked, or invalid: fix the header or mint/re-copy a token. `503 {"error":"mcp_unconfigured"}` (returned on `POST` with a well-formed Bearer header) means the deployment is missing a valid `DASHBOARD_ENCRYPTION_KEY` or D1 binding and must be fixed by the operator. Non-`POST` methods on `/mcp` return `405` regardless of token or configuration.
