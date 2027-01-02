# Feature: Stateless Remote MCP Server

## Scope

Workspace-scoped remote Model Context Protocol (MCP) access to review data in `mstar-inspector`. External MCP clients connect over stateless Streamable HTTP to `/mcp` with a workspace bearer token and call ten workspace-scoped tools: eight read-only tools (`list_repositories`, `list_pull_requests`, `get_pr_review`, `list_open_findings`, `get_fix_prompt`, `get_quality_insights`, `get_review_rules`, `list_feedback_candidates`) plus two state-changing tools within workspace scope (`record_finding_feedback`, `trigger_rerun`). Every tool carries MCP `2025-03-26` `annotations`. Workspace owners and admins mint, list, and revoke tokens from Workspace Settings; tokens are stored encrypted at rest with a one-way hash for lookup and revoked immediately. OAuth-capable MCP clients can also connect through an OAuth 2.1 Authorization Code + PKCE (S256) browser flow (`/.well-known/*` discovery, dynamic client registration, and an SSR Workspace Picker); the flow mints the same `workspace_mcp_tokens` rows labelled `OAuth: <clientName>`, so they appear and revoke in Workspace Settings alongside manually minted tokens.

Non-goals:

- No refresh tokens, device authorization flow, client credentials grant, or dynamic client deletion. OAuth and manually minted workspace tokens share one scope vocabulary, `mcp:read` and `mcp:write`; a legacy stored `["read"]` token normalizes to read-only `mcp:read`, and `/mcp` accepts manually minted and OAuth-issued bearer tokens identically under the same scope gate.
- No settings writes or repository mutations; the only state-changing tools are workspace-scoped finding feedback (`record_finding_feedback`) and manual review rerun triggering (`trigger_rerun`).
- No Durable Objects, no MCP session state (`Mcp-Session-Id` is neither issued nor required), and no server-initiated SSE stream (`GET /mcp` returns `405`).
- No new runtime npm dependency: the endpoint is Hono plus Zod (already a project dependency) speaking JSON-RPC 2.0 directly.

## Endpoint and Wrangler routing

- **Endpoint URL:** `POST /mcp` (canonical production URL `https://inspector.mstar.page/mcp`). The trailing-slash boundary `POST /mcp/` runs the exact same handler.
- **Worker mount:** `mcpApp` (`src/mcp/index.ts`) is mounted on the root Worker Hono app (`app.route("/", mcpApp)` in `src/worker/index.ts`) after `opsCommercialApp` and before `trailingSlashRedirect()` and `spaDispatch()`. It is reachable in both SaaS and self-hosted deployments and never falls through to SPA HTML serving or `/dashboard/login`. The OAuth discovery, registration, authorize, and token routes are registered on the same `mcpApp` before the `/mcp/*` catch-all, so `/mcp/oauth/*` is never shadowed by the `/mcp` handler.
- **Wrangler configuration (`wrangler.jsonc`):**
  - Both top-level `assets.run_worker_first` and `env.production.assets.run_worker_first` include `"/mcp*"` followed by `"/.well-known/oauth-protected-resource*"` and `"/.well-known/oauth-authorization-server"` (placed after `"/api/ops/*"` and before `"/"`). Requests to `/mcp*` and the OAuth well-known paths therefore invoke the Worker instead of short-circuiting to static assets.
  - `env.production.routes` is the templated production route list (`__PROD_ROUTE_HOST__` / `__PROD_ZONE_NAME__` placeholders; twelve patterns). It includes `__PROD_ROUTE_HOST__/mcp*`, `__PROD_ROUTE_HOST__/.well-known/oauth-protected-resource*` and `__PROD_ROUTE_HOST__/.well-known/oauth-authorization-server`, so each route wins longest-match over the marketing Worker route on `__PROD_ROUTE_HOST__/*` once the deploy pipeline substitutes the host and zone.
  - `containers` configuration is unchanged.
- **No session, CSRF, or cookie coupling on `/mcp`:** `/mcp` does not use dashboard cookies, `sameOriginGuard`, or CSRF checks; it relies solely on `Authorization: Bearer <token>`. The browser-facing `/mcp/oauth/authorize` endpoints are separate and use the dashboard session cookie plus their own request-scoped CSRF token and `__Host-mstar-mcp-oauth-csrf-<reqId>` cookie.

## Authentication and token lifecycle

### Bearer token format and verification

Clients send `Authorization: Bearer msm_<43-char base64url>` (header scheme `Bearer` is case-insensitive; surrounding whitespace is trimmed, and the token itself must contain no whitespace). Minted secrets are `msm_` followed by base64url encoding of 32 cryptographically random bytes.

Every `POST /mcp` request with a well-formed Bearer header re-authenticates from scratch (stateless, no auth cache) after the non-`POST` → `405` boundary check:

1. `Authorization` header missing or malformed → HTTP `401` `{ "error": "unauthorized" }` (checked before `env.DB` and encryption-key checks).
2. `env.DB` is absent, or `DASHBOARD_ENCRYPTION_KEY` (the secretbox master key) is missing/invalid → server configuration error, HTTP `503` with `{ "error": "mcp_unconfigured" }` (not `401`).
3. Compute the SHA-256 hex digest of the presented token and look up `workspace_mcp_tokens` by unique `token_hash` (indexed O(1) lookup).
4. Require a row to exist, `revoked_at` to be `NULL`, and the owning workspace's `deleted_at` to be `NULL`; otherwise reject.
5. Decrypt `secret_enc` with `createSecretbox(DASHBOARD_ENCRYPTION_KEY)` under the row-bound additional authenticated data (AAD) `workspace_mcp_tokens.secret_enc:<id>`. Any decryption failure or mismatch between decrypted plaintext and presented token (checked with a constant-time byte comparison) → reject. Moving ciphertext to another row fails AAD verification.
6. Parse and normalize the token's `scopes_json` array to the known scopes (`mcp:read` / `mcp:write`; a legacy stored `["read"]` normalizes to read-only `mcp:read`); an empty, malformed or unknown-scope array rejects the token.
7. After the Plan entitlement gate passes (below), best-effort update `last_used_at` when it is unset or at least 60 seconds old (`LAST_USED_THROTTLE_MS = 60_000`); a failed touch write never fails authentication. Rejected `403` requests do not update `last_used_at`.

On success, the authenticated context carries `workspaceId` (from the token row), `tokenId`, and `scopes` (the normalized `mcp:read` / `mcp:write` array; manually minted tokens default to `["mcp:read"]`, while OAuth-issued tokens carry the approved request scope array, which defaults to `mcp:read`).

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
| `scopes_json` | JSON array of normalized scopes (`mcp:read` and/or `mcp:write`); manually minted tokens default to `["mcp:read"]`, OAuth-issued tokens carry the approved request scope array (default `mcp:read`), and a legacy stored `["read"]` normalizes to `mcp:read` |
| `created_by`, `created_at` | Creator GitHub login and ISO creation timestamp |
| `last_used_at` | Last successful authentication timestamp (throttled updates), or `NULL` |
| `revoked_at`, `revoked_by` | Revocation timestamp and revoker GitHub login when revoked, else `NULL` |

Index `workspace_mcp_tokens_active` on `(workspace_id, revoked_at, created_at)` supports the active-cap count and active-first listing.

### Active cap, listing, and immediate revocation

- **Active cap:** at most **10** simultaneously active tokens per workspace (`MAX_ACTIVE_MCP_TOKENS_PER_WORKSPACE = 10`). Minting uses a conditional `INSERT ... SELECT ... WHERE (SELECT COUNT(*) FROM workspace_mcp_tokens WHERE workspace_id = ? AND revoked_at IS NULL) < 10`, so concurrent mints cannot exceed the cap. An 11th active token fails with `limit_reached` (HTTP `409` from the settings API). Revoked tokens do not count toward the cap.
- **Plaintext shown once:** the plaintext secret is returned only in the successful mint response and the one-time UI reveal. It is never written to logs or stored unencrypted, and subsequent list/read responses never include `secret`, `secret_enc`, or `token_hash`.
- **Metadata listing:** up to 100 rows (`WORKSPACE_MCP_TOKEN_LIST_LIMIT`), active rows first then newest first (`(revoked_at IS NOT NULL) ASC, created_at DESC, rowid DESC`). Each row has only `id`, `label`, `fingerprint`, `scopesJson` (JSON string, e.g. `"[\"mcp:read\"]"`), `createdBy`, `createdAt`, `lastUsedAt`, `revokedAt`, `revokedBy`.
- **Immediate revocation:** revocation sets `revoked_at` and `revoked_by` only on an active row matching both `id` and `workspace_id`. Because `/mcp` authenticates on every request and rejects `revoked_at IS NOT NULL`, a revoked token's very next `/mcp` call returns HTTP `401`. Missing, already-revoked, and foreign-workspace token IDs are indistinguishable and return `not_found` (HTTP `404` from the settings API).
- **Creator membership loss:** removing a workspace member, deleting a user, or demoting a member to `member` revokes that login's active tokens in the same atomic `db.batch(...)` as the membership/user mutation, before the membership/user row is deleted or updated. `deleteWorkspaceMember` stamps `revoked_by = 'system:member-removed'` scoped to `workspace_id`; `deleteUser` stamps `revoked_by = 'system:user-removed'` across all workspaces; `updateWorkspaceMemberRole` with `role = 'member'` stamps `revoked_by = 'system:role-demoted'` scoped to `workspace_id`. Every statement rides the same sole-owner/existence guard and matches `created_by` case-insensitively against `users.github_login`, so a refused write revokes nothing.
- **Workspace deletion:** deleting a workspace invalidates its MCP tokens immediately. Authentication rejects any token whose workspace has `deleted_at` set, and workspace retirement revokes every active token row (`revoked_at` stamped, `revoked_by = 'system:workspace-retired'`).

## OAuth 2.1 PKCE connect flow

OAuth-capable MCP clients discover the authorization server from `/mcp`, register dynamically, and complete an Authorization Code + PKCE (S256) browser flow against the dashboard session. Approving the flow mints a real `workspace_mcp_tokens` bearer token, so it authenticates `/mcp` exactly like a manually minted token and inherits the runtime Pro gate and Settings revocation unchanged.

### Discovery metadata

| Route | Status | Body | Cache-Control |
|---|---|---|---|
| `GET /.well-known/oauth-protected-resource` | `200` | RFC 9728 protected resource metadata | `public, max-age=300` |
| `GET /.well-known/oauth-protected-resource/mcp` | `200` | Same RFC 9728 document | `public, max-age=300` |
| `GET /.well-known/oauth-authorization-server` | `200` | RFC 8414 authorization server metadata | `public, max-age=300` |

`origin` is derived from the request URL (`new URL(c.req.url).origin`).

RFC 9728 protected resource metadata body:

```json
{
  "resource": "${origin}/mcp",
  "authorization_servers": ["${origin}"],
  "bearer_methods_supported": ["header"],
  "scopes_supported": ["mcp:read", "mcp:write"]
}
```

RFC 8414 authorization server metadata body:

```json
{
  "issuer": "${origin}",
  "authorization_endpoint": "${origin}/mcp/oauth/authorize",
  "token_endpoint": "${origin}/mcp/oauth/token",
  "registration_endpoint": "${origin}/mcp/oauth/register",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none"],
  "scopes_supported": ["mcp:read", "mcp:write"]
}
```

`GET /mcp` returns `405`; `POST /mcp` without a valid bearer token returns `401` with `WWW-Authenticate: Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` (see HTTP behavior below), which is how clients discover the resource metadata.

### Dynamic client registration (RFC 7591)

`POST /mcp/oauth/register` accepts a JSON object `{ "client_name"?: string, "redirect_uris": string[] }` and responds `Cache-Control: no-store`:

| Outcome | Status | Body |
|---|---|---|
| Registered | `201` | `{ "client_id": "mco_...", "client_name": string, "redirect_uris": string[], "token_endpoint_auth_method": "none", "grant_types": ["authorization_code"], "response_types": ["code"] }` |
| Invalid JSON, non-object body, non-string non-null `client_name`, or invalid `redirect_uris` | `400` | `{ "error": "invalid_client_metadata", "error_description": string }` |
| `env.DB` absent | `503` | `{ "error": "server_error", "error_description": "Dashboard storage is not configured." }` |

`client_id` is opaque `mco_` followed by base64url of 18 random bytes. A non-string, non-null `client_name` is invalid (`400 invalid_client_metadata`); an omitted or JSON `null` `client_name` (or a blank name after trimming) falls back to `MCP Client`, and any other string is trimmed and truncated to 120 characters. `redirect_uris` must be an array of 1–10 unique valid redirect URIs (rules below); an invalid registration writes zero rows.

### Redirect URI rules

Each registered `redirect_uri` must:

- be a non-empty string of at most 2048 characters with no whitespace or control characters;
- contain no `#` fragment and no `*` wildcard;
- parse with `new URL(...)`;
- use `http:` only for loopback hosts (`127.0.0.1`, `localhost`, `[::1]`), or `https:` with any non-empty host;
- contain no userinfo (`username`/`password`) and no fragment.

Authorization and token exchange require the presented `redirect_uri` to exactly match one of the client's registered URIs (and the URI bound to the authorization request/code).

### Authorization endpoint (`GET /mcp/oauth/authorize`)

Initial mode requires `response_type=code`, a registered `client_id`, a `redirect_uri` exactly matching the client's registered list, `code_challenge_method=S256`, a `code_challenge` matching `^[A-Za-z0-9_-]{43}$` (base64url SHA-256, no padding), and an optional `scope` that defaults to `mcp:read` and must be a non-empty space-delimited subset of `mcp:read` and `mcp:write`. Optional `state` is preserved (empty becomes `null`). Every validation failure returns a `400` HTML error page (`taskPage`, `Cache-Control: no-store`, CSP script hash for the theme bootstrap) and never a redirect or `Location` header. A valid initial request persists an authorization request row with a 10-minute TTL (`MCP_OAUTH_AUTH_REQUEST_TTL_MS`) and `csrf_token_hash = NULL`.

Resumed mode (`?req=<id>`) loads an existing authorization request; missing, consumed, expired (`expires_at <= now`), or unknown-client requests return the same `400` HTML error page. This mode is how `/dashboard/login?return_to=...` brings the user back after sign-in.

If the dashboard session cookie is missing or invalid (`DASHBOARD_SESSION_SECRET` unset or signature mismatch), the endpoint responds `302` to `/dashboard/login?return_to=${encodeURIComponent("/mcp/oauth/authorize?req=<id>")}`. `safeReturnPath` accepts the exact pathname `/mcp/oauth/authorize` with optional query while keeping every existing `/setup/` guard (same origin, at most 512 characters, no `//`, no `\`, no `.`/`..` normalization, no userinfo). `env.DB` absent returns `503` HTML.

Authenticated requests render the SSR Workspace Picker with `Cache-Control: private, no-store` and CSP headers carrying the `DASHBOARD_THEME_SCRIPT_SHA256` hash:

- Each render generates a fresh random CSRF token (24 random bytes, base64url), stores `sha256Hex(csrf)` in the authorization request's `csrf_token_hash`, and sets the cookie `__Host-mstar-mcp-oauth-csrf-<reqId>=<csrf>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`. The cookie is named for the authorization request so concurrent picker tabs hold independent cookies and never overwrite each other.
- The picker lists the signed-in user's live owner/admin memberships (`listWorkspaceMembershipOptions` filtered by `canManageRole`, then `workspaceMembershipsWithPlans`). Each workspace is a radio `name="workspace_id"` inside a form posting to `/mcp/oauth/authorize` with hidden `req` and `csrf` fields.
- Workspaces where `isMcpAllowedForPlan(planId, mode)` is true are enabled; the first allowed workspace is checked by default. Disallowed SaaS Free workspaces are rendered `disabled` with a `Pro required` pill and an `Upgrade to Pro` link to `/dashboard/<slug>/settings?tab=plan-usage`.
- When at least one workspace is allowed, an `Approve` submit (`decision=approve`) is rendered; when none is allowed, the `Approve` button is omitted while `Deny` (`decision=deny`) remains. With no manageable workspaces, the page says so.

### Authorization submission (`POST /mcp/oauth/authorize`)

The form is `application/x-www-form-urlencoded` with `req`, `csrf`, `decision` (`approve` or `deny`), and `workspace_id` (required for approve). All error responses are HTML pages with `Cache-Control: no-store` and the dashboard CSP.

1. Missing or invalid dashboard session → `403` HTML.
2. Request: a missing `req` field, a `req` outside the `mor_` base64url id shape (`^mor_[A-Za-z0-9_-]{24}$`), or an unknown/consumed/expired request → `400` HTML.
3. CSRF: both the submitted `csrf` and the `__Host-mstar-mcp-oauth-csrf-<reqId>` cookie for that request must match `^[A-Za-z0-9_-]{32}$` (the shape of `randomToken(24)`), be equal to each other (constant-time), and `sha256Hex(csrf)` must equal the row's `csrf_token_hash` (constant-time). Missing, malformed, wrong-length, or mismatched values → `403` HTML with no state change.
4. `decision` other than `approve`/`deny` → `400` HTML.
5. `decision=deny`: atomically consumes the authorization request (`UPDATE ... SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`; losing a concurrent consume → `400` HTML), then `302` to `redirect_uri` with `error=access_denied` and `state` when present (existing query parameters on the redirect URI are preserved) and an expired request CSRF cookie (`__Host-mstar-mcp-oauth-csrf-<reqId>=; Max-Age=0`).
6. `decision=approve`: requires `workspace_id` in the caller's live manageable memberships (missing/foreign/non-manager → `403` HTML). The live plan is re-resolved (`resolveWorkspacePlan` + `isMcpAllowedForPlan`); a disallowed workspace returns `403` HTML `Remote MCP requires a Pro workspace plan.` with zero codes issued and the authorization request left unconsumed. Otherwise the request is atomically consumed (losing a race → `400` HTML), an authorization code is issued (`moc_` + base64url of 32 random bytes; only `sha256Hex(code)` is stored in `code_hash`; 5-minute TTL `MCP_OAUTH_CODE_TTL_MS`; bound to `client_id`, `workspace_id`, `actor = session.login`, `redirect_uri`, `code_challenge`, and `scope`), the client's `last_used_at` is touched best-effort, and the response is `302` to `redirect_uri` with `code` and `state` (when present), expiring the CSRF cookie.

### Token exchange (`POST /mcp/oauth/token`)

Accepts `application/x-www-form-urlencoded` or a JSON object (string values only) with `grant_type`, `code`, `client_id`, `redirect_uri`, `code_verifier`. Every response — success and error — carries `Cache-Control: no-store`, `Pragma: no-cache`, and `Content-Type: application/json; charset=utf-8`.

| Condition | Status | Body |
|---|---|---|
| `env.DB` absent | `503` | `{ "error": "server_error", "error_description": "Dashboard storage is not configured." }` |
| Unparseable body/unsupported content type | `400` | `{ "error": "invalid_request" }` |
| `grant_type` missing or empty | `400` | `{ "error": "invalid_request" }` |
| `grant_type !== "authorization_code"` | `400` | `{ "error": "unsupported_grant_type" }` |
| `code`, `client_id`, `redirect_uri`, or `code_verifier` missing/empty | `400` | `{ "error": "invalid_request" }` |
| Code invalid, already used, expired (`expires_at <= now`), wrong `client_id`, wrong `redirect_uri`, verifier not matching RFC 7636 `^[A-Za-z0-9._~-]{43,128}$`, or S256 challenge mismatch | `400` | `{ "error": "invalid_grant" }` |
| Code consumed, but the workspace is deleted (`deleted_at IS NOT NULL`) or its live plan fails `isMcpAllowedForPlan` (Pro-to-Free downgrade) | `403` | `{ "error": "access_denied", "error_description": "Remote MCP requires a Pro workspace plan." }` — zero tokens minted |
| Workspace already has 10 active MCP tokens | `400` | `{ "error": "invalid_request", "error_description": "Workspace MCP token limit reached." }` — zero tokens minted |
| Encryption key missing/invalid | `503` | `{ "error": "server_error", "error_description": "MCP token signing is not configured." }` — zero tokens minted |
| Success | `200` | `{ "access_token": "msm_...", "token_type": "Bearer", "scope": string, "workspace_id": string }` |

Code consumption is atomic and single-use: `consumeMcpOAuthCode` looks up `sha256Hex(code)`, rejects the invalid conditions above (leaving the row unused for pre-update failures), compares the computed S256 challenge `BASE64URL(SHA-256(ASCII(code_verifier)))` to the stored `code_challenge` with a constant-time comparison, and only then runs `UPDATE mcp_oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`; a `changes !== 1` result (replay or concurrent exchange) returns `invalid_grant`. The code is consumed before the workspace/plan re-check, so a downgraded exchange returns `403 access_denied` and the code cannot be replayed.

On success the token is minted through `mintWorkspaceMcpToken` with `createdBy` equal to the approving user's login, `now`, and `masterKey: DASHBOARD_ENCRYPTION_KEY`. The `label` is `OAuth: <clientName>` when that fits within 64 characters; longer client names keep the `OAuth: ` prefix, truncate the name to fit, and append a `#<last 4 of client_id>` suffix so the total stays at most 64 characters and distinct clients receive distinct labels (`MCP Client` fallback if the client row is missing). The minted row is an ordinary `workspace_mcp_tokens` row whose `scopes_json` is the approved request scope array (default `["mcp:read"]`; e.g. `["mcp:read"]` or `["mcp:read","mcp:write"]`); the `scope` field echoed in the OAuth response is the granted request scope string.

### OAuth storage schema

Migration `0185_mcp_oauth.sql` creates three new tables and three indexes, with no seed rows and no `ALTER` on existing tables:

| Table | Columns | Notes |
|---|---|---|
| `mcp_oauth_clients` | `client_id` PK, `client_name`, `redirect_uris_json`, `created_at`, `last_used_at` | Registered public clients (`token_endpoint_auth_method: none`) |
| `mcp_oauth_auth_requests` | `id` PK, `client_id`, `redirect_uri`, `code_challenge`, `code_challenge_method`, `state`, `scope`, `csrf_token_hash`, `created_at`, `expires_at`, `consumed_at` | `client_id` FK → `mcp_oauth_clients(client_id) ON DELETE CASCADE`; `CHECK (code_challenge_method = 'S256')`; 10-minute TTL |
| `mcp_oauth_codes` | `code_hash` PK, `client_id`, `workspace_id`, `actor`, `redirect_uri`, `code_challenge`, `scope`, `created_at`, `expires_at`, `used_at` | `client_id` FK → `mcp_oauth_clients(client_id) ON DELETE CASCADE`; `workspace_id` FK → `workspaces(id) ON DELETE CASCADE`; 5-minute TTL; raw code never stored |

Indexes: `idx_mcp_oauth_auth_requests_expires_at(expires_at)`, `idx_mcp_oauth_codes_workspace_id(workspace_id)`, `idx_mcp_oauth_codes_expires_at(expires_at)`.

Expired `mcp_oauth_auth_requests` and `mcp_oauth_codes` rows (`expires_at <= now`) are pruned opportunistically inside `createMcpOAuthAuthRequest` and `issueMcpOAuthCode` before each insert, using the `expires_at` indexes; unexpired rows (consumed or not) remain. The `*/15 * * * *` cron sweep additionally deletes stale never-used `mcp_oauth_clients` rows (`last_used_at IS NULL`, older than 30 days, with no unexpired authorization request or code). `POST /mcp/oauth/register` and `GET /mcp/oauth/authorize` enforce a fixed-window per-IP cap (60 requests/minute keyed by `CF-Connecting-IP` through `IDEMPOTENCY_KV`) returning HTTP `429` with `Retry-After` before any D1 write.

### Unified Workspace Settings listing and revocation

OAuth-issued tokens are real `workspace_mcp_tokens` rows, so they appear in `GET /dashboard/:workspaceRef/api/settings/mcp-tokens` and the Settings UI list alongside manually minted tokens (label matches the token-exchange rule: `OAuth: <clientName>` when that fits within 64 characters, otherwise the truncated name plus `#<last 4 of client_id>` so the total stays at most 64 characters, `createdBy` = approving user, `scopesJson` the approved scope array such as `["mcp:read"]` or `["mcp:read","mcp:write"]`). They count toward the same 10-active-token cap and are revoked with the same `DELETE /dashboard/:workspaceRef/api/settings/mcp-tokens/:id`; revocation takes effect on the token's next `/mcp` request (`401` with `resource_metadata`).

## Plan entitlement

Remote MCP is a Pro feature on SaaS and is always available on self-hosted deployments. One shared predicate, `isMcpAllowedForPlan(planId, mode)` (`src/dashboard/entitlement.ts`), built on `isFreeTierPlan`, is the only plan check used by the runtime endpoint, the settings API, and the Settings UI: `self-hosted` is always allowed; `saas` is allowed iff the resolved plan is not free (`pro` and `unlimited` allowed, `free`, `null`, and `undefined` denied).

The plan is resolved per request, never stored on the token: `resolveWorkspacePlan(db, workspaceId, mode, { includeAppCaps: false })` returns `unlimited` for `self-hosted` before any database read, otherwise the workspace's active subscription plan or the seeded `free` plan. Because the check runs on every request, a Pro-to-Free downgrade takes effect on the very next `/mcp` call with an already-valid token; no token revocation or redeploy is needed.

- **Maintenance gate (`handleMcpRequest` in `src/mcp/index.ts`):** after `env.DB` is confirmed present and before the Bearer header is parsed, a closed maintenance window returns HTTP `503` with `Content-Type: application/json; charset=utf-8` and body `{"error":"maintenance","reason":"...","since":"...","message":"maintenance in progress"}`; no authentication, body read, method execution or `last_used_at` update occurs.
- **Runtime gate (`handleMcpRequest` in `src/mcp/index.ts`):** after bearer-token authentication succeeds (authentication is called with `touchLastUsed: false`) and before the request body is read or parsed as JSON-RPC, the handler resolves the active plan and returns HTTP `403` with `Content-Type: application/json; charset=utf-8` and body `{"error":"mcp_requires_pro"}` when `isMcpAllowedForPlan(plan.id, mode)` is false. A rejected request has no `WWW-Authenticate` header, produces no JSON-RPC response, executes no method or tool, and does not update `last_used_at`. Only when the gate passes does `touchWorkspaceMcpTokenLastUsed` refresh `last_used_at` under the existing best-effort 60-second throttle. All ten tools, including the state-changing `record_finding_feedback` and `trigger_rerun`, remain behind this runtime `403` before JSON-RPC parsing or dispatch.
- **Settings API:** `GET /dashboard/:workspaceRef/api/settings/mcp-tokens` (`mcpTokenListRoute`) returns `{ "tokens": ..., "mcp_allowed": boolean, "plan_id": string }` where `mcp_allowed` is `isMcpAllowedForPlan(plan.id, mode)` and `plan_id` is the resolved plan id; it remains open on Free so legacy tokens stay visible. `POST /dashboard/:workspaceRef/api/settings/mcp-tokens` (`mcpTokenCreateRoute`) checks the plan after `canManageApp` and before JSON body parsing or minting, returning `403` `{ "error": "mcp_requires_pro" }` on a disallowed plan and writing no token row. `DELETE /dashboard/:workspaceRef/api/settings/mcp-tokens/:id` (`mcpTokenRevokeRoute`) stays open to `canManageApp` on Free so downgraded workspaces can revoke legacy tokens.
- **Settings UI (`WorkspaceMcpTokensRow`):** reads `mcp_allowed` and `plan_id` from the list response (`mcp_allowed` defaults to allowed when the field is missing or not a boolean, preserving compatibility with older responses). Before the list is loaded, initial entitlement comes from boot (`deploymentMode` and the membership's `planId`); once loaded, the list response wins. When `mcp_allowed === false` (including SaaS Free boot on first render), it renders the Pro lock notice and an upgrade link to the workspace Plan & Usage tab (`${apiBase()}/settings?tab=plan-usage`) instead of the mint form, while still listing legacy tokens and allowing Revoke. A `403 mcp_requires_pro` from minting maps to the Pro-required error copy rather than the generic mint failure.
- **OAuth flow gates:** the same `isMcpAllowedForPlan` predicate gates the OAuth flow at three points — the SSR Workspace Picker renders disallowed SaaS Free workspaces `disabled` with the upgrade link, `POST /mcp/oauth/authorize` approve re-checks the live plan (`403` HTML, no code, request unconsumed), and `POST /mcp/oauth/token` re-checks the live workspace and plan (Pro-to-Free downgrade or deleted workspace → `403` `access_denied`, zero token minted). Self-hosted deployments remain allowed throughout.

## HTTP behavior of `/mcp`

Precedence: unknown `/mcp/*` subpaths other than `/mcp/` return `404` first; on `/mcp` and `/mcp/`, `handleMcpBoundary` returns `405` for any non-`POST` method before authentication, then `handleMcpRequest` checks `env.DB` (`503 mcp_unconfigured`), maintenance (`503 maintenance`), Bearer header syntax (`401`), encryption-key configuration (`503`), token validity (`401`), the workspace plan entitlement (`403`), and finally the JSON-RPC payload.

| Request | HTTP status | Headers / body |
|---|---|---|
| Non-`POST` method (`GET`, `DELETE`, `PUT`, `PATCH`, `OPTIONS`, …) on `/mcp` or `/mcp/` (regardless of token) | `405` | `Allow: POST`, `Content-Type: application/json; charset=utf-8`, body `{"error":"method_not_allowed"}` (never reaches authentication or the JSON-RPC handler) |
| `POST /mcp` or `POST /mcp/` during a closed maintenance window (with `env.DB` present) | `503` | `Content-Type: application/json; charset=utf-8`, body `{"error":"maintenance","reason":"...","since":"...","message":"maintenance in progress"}` |
| `POST /mcp` or `POST /mcp/` with missing or malformed `Authorization: Bearer` header | `401` | `WWW-Authenticate: Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`, `Content-Type: application/json; charset=utf-8`, body `{"error":"unauthorized"}` |
| `POST /mcp` or `POST /mcp/` with a well-formed Bearer header when `env.DB` is absent or `DASHBOARD_ENCRYPTION_KEY` is missing/invalid (regardless of whether the token itself is valid) | `503` | `Content-Type: application/json; charset=utf-8`, body `{"error":"mcp_unconfigured"}` |
| `POST /mcp` or `POST /mcp/` with a well-formed Bearer header on a configured server when the token is unknown, revoked, fails decrypt/plaintext match, or lacks an accepted scope (`mcp:read`, with legacy `read` normalized to it) | `401` | `WWW-Authenticate: Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`, `Content-Type: application/json; charset=utf-8`, body `{"error":"unauthorized"}` |
| `POST /mcp` or `POST /mcp/` with a valid token on a configured SaaS deployment whose workspace plan is Free (`free`, including after a Pro-to-Free downgrade) | `403` | `Content-Type: application/json; charset=utf-8`, body `{"error":"mcp_requires_pro"}` — no `WWW-Authenticate` header; checked after token validity and before JSON-RPC payload parsing/dispatch; no tool executes and `last_used_at` is not updated |
| `POST /mcp` or `POST /mcp/` with valid token on an allowed plan (`self-hosted`, or SaaS `pro`/`unlimited`) and JSON-RPC payload | `200` (or `202` for any valid notification without `id`) | `200`: `Content-Type: application/json; charset=utf-8`, JSON-RPC 2.0 response object; `202`: empty body |
| Any method on unknown `/mcp/*` subpath (other than `/mcp/` itself) | `404` | `Content-Type: application/json; charset=utf-8`, body `{"error":"not_found"}` — never `spaDispatch` or login redirect |

Both `401` rows derive `origin` from the request URL (`new URL(c.req.url).origin`). `/mcp` never responds `302 /dashboard/login` and never rejects with a CSRF `403`.

## MCP protocol (`2025-03-26`)

The server implements stateless **Streamable HTTP** transport at protocol version `2025-03-26` over **JSON-RPC 2.0**. Every request is independent: there is no `initialize`-bound session, no session header requirement, and batch arrays are not supported (a JSON array or other non-object body returns `-32600`).

**Scope enforcement.** `authenticateWorkspaceMcpToken` returns the normalized token scopes (`mcp:read` / `mcp:write`; a legacy stored `["read"]` maps to read-only `mcp:read`), and `handleMcpRequest` passes them on `McpToolContext.scopes`. Before invoking any tool whose `annotations.readOnlyHint !== true` (`record_finding_feedback`, `trigger_rerun`), the handler requires `mcp:write` and fails closed with an MCP error result (`isError: true`) naming the missing authorization, executing nothing and mutating no state; a read-only token (`mcp:read`, including a legacy `["read"]` one) can call every read-only tool and is refused the two write tools.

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

`WorkspaceMcpTokenMetadata` fields: `id`, `label`, `fingerprint`, `scopesJson` (stringified JSON array such as `"[\"mcp:read\"]"` or `"[\"mcp:read\",\"mcp:write\"]"`), `createdBy`, `createdAt`, `lastUsedAt` (`string | null`), `revokedAt` (`string | null`), `revokedBy` (`string | null`). `secret_enc`, `token_hash`, and plaintext are never part of this type. Manual creation accepts an optional scope selection limited to `mcp:read` / `mcp:write` (safe default `mcp:read`) and stores the normalized array. Tokens minted by the OAuth 2.1 PKCE flow are ordinary rows carrying the scope bound to the authorization request (label `OAuth: <clientName>`, `createdBy` = approving user's login, default `["mcp:read"]`) and are revoked through the same `DELETE` route.

## Workspace Settings UI surface

On the SPA Workspace Settings page (`WorkspaceSettingsPage.tsx`), the `mcp` tab (`?tab=mcp`, present in `allowedTabs` only when `isMcpAllowedForPlan(membership.planId, deploymentMode)`) renders `<WorkspaceMcpTokensRow locale={boot.locale} workspaceRef={ref} />` inside the existing `canManage` (owner/admin) gate. Plain members never see or fetch the MCP management block (they see the page's owner-only settings notice).

OAuth-issued tokens are ordinary workspace MCP tokens, so they appear in the same list and use the same Revoke flow.

For owner/admin users, the block (`data-slot="settings-row"`, `data-setting="workspace-mcp-tokens"`, Atelier Stream components and tokens) provides:

- **Endpoint URL:** displays `${window.location.origin}/mcp` with a Copy button and a bearer-auth hint (`Authorization: Bearer <token>`).
- **Connect your coding agent guide (`data-slot="mcp-token-connect-guide"`):** rendered only when `entitlementKnown && mcpAllowed` (between the endpoint header and the mint form); hidden in the Pro lock state and while entitlement is unknown. It explains OAuth 2.1 browser one-click authorization (enter the live endpoint URL in Claude Code, Cursor, or Codex and approve in the browser; the issued token appears in the list below as `OAuth: <client>` and can be revoked at any time), offers three one-click copyable snippets all built from the live `endpointUrl` — Claude Code CLI `claude mcp add --transport http mstar-inspector <endpointUrl>`, Cursor / Windsurf `mcpServers` JSON with `url: <endpointUrl>`, and Codex / Generic HTTP `URL: <endpointUrl>` with an `Authorization: Bearer <token>` line plus a hint that OAuth clients need only the URL — and shows a one-line localized ready-to-try sample prompt (`data-slot="mcp-token-connect-sample-prompt"`). Each snippet's Copy button reuses the same clipboard outcome handling (`Copied` only on success, inline `mcpTokensCopyFailed` alert on failure) with a localized per-client `aria-label`.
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

OAuth-capable MCP clients do not need a pasted token: point them at `<origin>/mcp`, let them follow the `401` `WWW-Authenticate` `resource_metadata` discovery, register dynamically, and complete the browser Workspace Picker flow. The resulting token is labelled `OAuth: <clientName>` and appears in Workspace Settings for revocation.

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

- **Transport security:** always use `https://` endpoints outside local development; a bearer token grants read access to all review data in its workspace (`mcp:read`) and, only when minted with `mcp:write`, allows recording finding feedback and triggering manual review reruns within that workspace (subject to the Pro entitlement gate, maintenance and live rerun guards).
- **Revocation procedure:** revoke from Workspace Settings (`DELETE` under the hood) — no restart or redeploy is needed, and subsequent requests with that token (manually minted or OAuth-issued) immediately fail with `401` and `WWW-Authenticate: Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`.
- **Loss of plaintext:** a lost token cannot be recovered because only ciphertext and SHA-256 hash are stored; mint a replacement token and revoke the old one.
- **OAuth flow security:** authorization requests expire after 10 minutes and codes after 5 minutes; codes are stored only as SHA-256 hashes, are single-use via a conditional update, and require exact `client_id`/`redirect_uri` match plus S256 PKCE verification with a constant-time comparison. The CSRF token is stored hashed on the authorization request row and mirrored in an `HttpOnly; Secure; SameSite=Lax` `__Host-` cookie, and `redirect_uri` validation rejects fragments, userinfo, wildcards, whitespace, non-http(s) schemes, and non-loopback `http`.
- **Troubleshooting `401` vs `503`:** on `POST /mcp`, `401` (always with `WWW-Authenticate: Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`) means the Bearer header is missing/malformed or — on a configured server — the token is unknown, revoked, or invalid: fix the header or mint/re-copy a token (or re-run the OAuth connect flow). `503 {"error":"mcp_unconfigured"}` (returned on `POST` with a well-formed Bearer header) means the deployment is missing a valid `DASHBOARD_ENCRYPTION_KEY` or D1 binding and must be fixed by the operator. Non-`POST` methods on `/mcp` return `405` regardless of token or configuration.
