# Security model — mstar-inspector

Facts marked **(owner)** are decisions of the repository owner; everything else describes the code as of 2027-01-01.

## System overview
Cloudflare-hosted GitHub App platform for automated PR reviews. One Worker (`src/worker/entry.ts`, Hono) serves the dashboard SPA and API, receives per-App GitHub webhooks (`POST /webhook/:workspaceId/:appId`), serves Remote MCP at `/mcp` with OAuth 2.1 PKCE endpoints, exposes the signed Ops commercial control plane (`/api/ops/commercial/*`), runs a queue consumer + Cloudflare Workflow per review attempt, and crons (failure sweep, Check lane). Reviews run in one-shot Cloudflare Sandbox containers (`sandbox-image/`, `packages/runner/`). State lives in D1 (`migrations/`, `src/store/`, `src/dashboard/*-store.ts`), KV (`IDEMPOTENCY_KV`, idempotency), the private R2 bucket `REVIEW_INPUT_BUCKET` (prepared review-input manifests and chunks, read through short-lived presigned GET URLs signed with `R2_PRESIGN_ACCESS_KEY_ID` / `R2_PRESIGN_SECRET_ACCESS_KEY`), and Durable Object storage (`PrReviewCoordinator`, `KeyCooldownV1`). Infrastructure is in-repo: `wrangler.jsonc`, `sandbox-image/Dockerfile`, `.github/workflows/`.

Deployment shape that matters: **SaaS multi-tenant (`DEPLOYMENT_MODE=saas`)** **(owner)**. Self-hosted shares the code but is secondary.

## Components
| Component | Code | Trust boundary |
|---|---|---|
| Dashboard API | `src/dashboard/**`, `src/worker/index.ts`, `src/worker/spa-dispatch.ts`, `src/worker/handlers.ts` | Internet ↔ signed-in users; workspace isolation; Worker → App-declared custom provider `base_url` (model listing in `loadDeclaredVocabulary`, `src/dashboard/index.ts`, can send a stored BYOK key from the Worker, outside the sandbox) |
| Dashboard SPA | `src/spa/**`, `src/design-system/**`, `src/i18n/**` | Browser |
| Auth | `src/dashboard/oauth.ts`, `src/dashboard/session.ts`, `src/dashboard/users.ts`, `src/dashboard/invite-store.ts` | GitHub OAuth ↔ session cookie |
| Webhooks | `src/worker/webhooks.ts`, `POST /webhook/:workspaceId/:appId` in `src/worker/index.ts` | GitHub (and anyone on the internet) ↔ Worker |
| Installation setup | `GET`/`POST /setup/:appId` (`src/dashboard/index.ts`, `installationSetupRoute` / `installationSetupConfirmRoute`) | GitHub App installation redirect + signed-in workspace manager ↔ `github_apps.client_secret_enc` App-user authorization |
| Review pipeline | `src/pipeline/**`, `src/workflow/**`, `src/review/**`, `src/store/**`, `src/worker/{sweep,check-reconcile,lifecycle-reconcile}.ts` | Worker ↔ GitHub API (installation tokens) ↔ sandbox ↔ private R2 `REVIEW_INPUT_BUCKET` |
| Sandbox runner | `packages/runner/**`, `packages/shared/**`, `sandbox-image/**` | Untrusted PR content + coding agent ↔ credentials |
| Remote MCP | `src/mcp/**`, `src/store/{workspace-mcp-tokens,mcp-oauth}.ts` | MCP clients (OAuth 2.1 PKCE or workspace bearer token) ↔ workspace-scoped tools |
| Signed Ops control plane | `src/worker/ops-commercial.ts`, `src/store/ops-control-plane-keys.ts` | Operator-minted Ops keys (`ops_control_plane_keys`) ↔ tenant commercial catalog/quota state |
| Billing boundary | `src/worker/{billing-gateway,billing-events,billing-catalog}.ts`, `src/dashboard/billing-*.ts` | Deployment-private billing gateway ↔ signed inbound webhooks and browser handoff |
| Durable Objects | `src/pipeline/pr-coordinator.ts` (`PrReviewCoordinator`), `src/worker/key-cooldown.ts` (`KeyCooldownV1`) | Per-PR serialization/preemption and per-App proxy key cooldowns |
| Operator admin | `src/admin/**` (`/_internal_admin`, saas only) | Platform operators ↔ all tenants |
| Infrastructure | `wrangler.jsonc`, `.github/workflows/**`, `migrations/**` | Deploy pipeline |

## Entry points and who reaches them
- `/dashboard/*` and its API: anyone who signs in with GitHub; existing users can always sign in; while the `signup_open` flag is on, any new GitHub login can create an account **(owner: anyone with a GitHub login can sign up)**, except logins removed from the platform, which are refused at sign-in; a user without memberships lands on the workspace-creation screen, and creating a workspace is a separate request (`POST /dashboard/api/workspaces`) gated by the `workspace_creation_open` flag and, in saas, the free-workspace-slot entitlement. Sign-in itself never creates or joins a workspace. Roles per workspace: owner, admin, member; invitees; outsiders get 404.
- `POST /webhook/:workspaceId/:appId`: internet-reachable; authenticated by HMAC with the App's decrypted webhook secret.
- `/setup/:appId` (`GET` and `POST`): the manifest App's `setup_url` target; sits outside `/dashboard/*` (no workspace segment) but passes `dashboardMaintenanceGate`. `GET` requires a signed-in session and a claimable workspace for that manager (else 403), refuses an unknown/retired App (404) and an incomplete credential pair (409). `POST` additionally requires the signed setup-intent cookie, the hidden token and the session login to agree before any GitHub call; a live legacy binding or a caller without a claimable workspace writes nothing. It is the only half that starts the App-user authorization for an App with `client_secret_enc` configured.
- `/mcp` (and `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/mcp/oauth/register`, `/mcp/oauth/authorize`, `/mcp/oauth/token`): stateless Streamable HTTP MCP server. Requests authenticate with a workspace bearer token (`msm_...`) or an OAuth 2.1 PKCE (S256) access token; missing/invalid/revoked tokens get `401` with `WWW-Authenticate: Bearer`; non-`POST` gets `405`. The OAuth authorize `GET`/`POST` requires a dashboard session and workspace manager role and enforces a per-request single-use CSRF cookie (`__Host-mstar-mcp-oauth-csrf-<reqId>`) bound to the stored auth request plus its SHA-256 hash. Scopes are enforced on the token: `mcp:read` admits the eight read-only tools, `mcp:write` admits the two state-changing tools (`record_finding_feedback`, `trigger_rerun`); the default grant is both. On SaaS every `/mcp` request and token mint requires a paid plan (`pro` or `unlimited`), else `403 { "error": "mcp_requires_pro" }`; on self-hosted Remote MCP is open.
- `/api/ops/commercial/*`: SaaS-only signed Ops control plane; self-hosted returns 404 before any DB or key read. Every request must carry `x-ops-timestamp`, `x-ops-actor` and `x-ops-signature`, an HMAC-SHA256 over `timestamp\nMETHOD\npath\nactor\n<exact body bytes>` verified constant-time against every active key in `ops_control_plane_keys` within a 300-second window; query strings are refused and bodies are capped at 65,536 bytes. Missing/malformed `DASHBOARD_ENCRYPTION_KEY` or zero active keys fail closed with `503 ops_control_plane_unconfigured`; undecryptable ciphertext fails with `503 ops_control_plane_unavailable`.
- `/api/billing/events` (and the catalog intake): SaaS-only; self-hosted returns 404 before signature or DB work. Inbound webhooks require `BILLING_GATEWAY_SECRET` and verify HMAC-SHA256 over `timestamp.rawBody` on the exact received bytes within a 300-second window; bodies are capped (256,000 bytes for events) and parsed only after the signature is accepted. Live-mode admission fails closed: `BILLING_LIVEMODE=true` admits only live payloads and any other value admits only test/false payloads. The browser submits the signed subscription/top-up handoff to `BILLING_HANDOFF_URL` (absolute `https`); Inspector itself makes no outbound billing HTTP call. Missing configuration answers `503 billing_gateway_unconfigured`.
- PR content (diff, titles, comments, @mentions) from authors on repos where an App is installed reaches the review agent inside the sandbox.
- `/_internal_admin/*`: only logins in `PLATFORM_OPERATORS` (`src/admin/gate.ts`); others get an indistinguishable 404. Operator user removal (`DELETE /_internal_admin/api/users/:login`) writes a `removed_logins` tombstone (sign-in then refuses the login until deliberate re-admission), deletes the user's memberships and `users` row, and writes one `user.removed` audit event; it is refused with zero writes when the target is the sole owner of any live workspace.
- Cron and queue handlers: internal.

## Assets (items marked (owner) were named critical by the owner)
- **BYOK provider API keys, GitHub App private keys (PEM) and webhook secrets** **(owner)** — AES-GCM secretbox with per-field AAD (`src/dashboard/secretbox.ts`), key `DASHBOARD_ENCRYPTION_KEY`.
- **GitHub App client secret `github_apps.client_secret_enc`** — encrypted in D1 with secretbox AAD `github_apps.client_secret_enc:<appId>`; its plaintext `client_id` is a public identifier. Used by the `/setup/:appId` App-user authorization flow.
- **Ops control-plane signing keys in `ops_control_plane_keys`** — AES-GCM secretbox under `DASHBOARD_ENCRYPTION_KEY` with AAD `ops_control_plane_keys.secret_enc:<id>`; at most five active rows, plaintext returned once at mint, metadata-only audit rows (`ops_control_plane_key.create` / `.revoke`).
- **Billing gateway secret `BILLING_GATEWAY_SECRET`** — deployment-private HMAC secret that signs handoff payloads and verifies inbound catalog/event webhooks; `BILLING_HANDOFF_URL` is its companion absolute-`https` endpoint.
- **R2 review-input data and presign keys** — private bucket `REVIEW_INPUT_BUCKET` (no public bucket, no custom domain, no `r2.dev`); `R2_PRESIGN_ACCESS_KEY_ID` / `R2_PRESIGN_SECRET_ACCESS_KEY` are Object-Read-Only credentials scoped to that one bucket, used to sign short-lived GET URLs that are treated as bearer secrets (never logged, stored, or passed through argv/env/stdin).
- **Remote MCP credentials** — workspace tokens (`msm_...`) stored hashed in `workspace_mcp_tokens` with `mcp:read`/`mcp:write` scopes and a cap of 10 active per workspace; OAuth clients, single-use authorization codes/auth requests with PKCE S256 and CSRF token hashes in `mcp_oauth_*`.
- **Cross-workspace data isolation** — Apps, targets, review findings, insights, members, invites **(owner)**.
- **Source code of reviewed repositories / installation tokens** **(owner)** — tokens passed to git via `GIT_CONFIG_*` env (`src/pipeline/gitops.ts`).
- **Integrity of review results and Check Runs**, including prompt injection from PR content **(owner)** — `src/pipeline/checks.ts`, `comment.ts`, `review-threads.ts`, publication proof.
- **Operator admin surface and support grants** **(owner)** — `src/admin/support-grants.ts`, audit_events.
- Session secret `DASHBOARD_SESSION_SECRET`, OAuth client secret (listed from the code; not rated by the owner).

## Shipped security boundaries
1. **Remote MCP + OAuth 2.1 PKCE.** `/mcp` is a stateless workspace-scoped tool surface authenticated by either a hashed workspace bearer token or the OAuth 2.1 Authorization Code + PKCE (S256) flow (RFC 9728 protected-resource and RFC 8414 authorization-server discovery, RFC 7591 dynamic client registration). Authorization requires a dashboard session plus workspace manager role; the consent form carries a per-request single-use CSRF cookie (`__Host-mstar-mcp-oauth-csrf-<reqId>`, 600 s) that must match the submitted token and its stored SHA-256 hash constant-time. Access tokens carry `mcp:read` and/or `mcp:write` scopes and tool dispatch enforces them. SaaS requires a paid plan.
2. **Signed Ops Commercial Control Plane.** `/api/ops/commercial/*` is a separate trust boundary from the billing gateway: every active key in `ops_control_plane_keys` (max 5, D1 secretbox under `DASHBOARD_ENCRYPTION_KEY`, row-bound AAD) signs method, pathname, actor and exact body bytes with a 300-second timestamp window. Self-hosted refuses before DB/key reads; query strings and oversized bodies are refused.
3. **Billing Gateway & Webhooks + CSP `form-action` pinning.** Inbound `POST /api/billing/events` (and catalog) webhooks are verified over the exact received bytes with `BILLING_GATEWAY_SECRET`; livemode admission is fail-closed via `BILLING_LIVEMODE`; browser handoffs submit a signed payload to the absolute-`https` `BILLING_HANDOFF_URL`. Dashboard and Worker responses carry a strict CSP whose `form-action 'self' https://github.com` pins form submissions to the exact GitHub origin (no wildcard), alongside `default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'` and `base-uri 'self'`.
4. **Private R2 `REVIEW_INPUT_BUCKET` & presign keys.** Prepared review input is stored as chunks and a manifest in a private R2 bucket; the Worker mints short-lived presigned GET URLs with deployment-scoped `R2_PRESIGN_ACCESS_KEY_ID` / `R2_PRESIGN_SECRET_ACCESS_KEY` (Object Read Only on that bucket). Missing or malformed configuration fails closed before signing or before the container starts; the scheduled reconciler sweeps only objects no handoff row points at past `platform.reconcile.artifacts.orphan_retention_ms`.
5. **Zero-key LLM Proxy & Durable Objects.** With `platform.llm_proxy_enabled` ON, the sandbox holds only a capability token and reaches `llm-proxy.internal` through `LlmProxyGateway`; the Worker verifies the frozen capability declaration (digest, expiry, call budget, provider/model/endpoint allowlist, DO and D1 revocation), swaps in the App's real upstream key and forwards with redirects disabled. Pre-first-byte failures rotate the per-App key pool with cooldowns stored by `KeyCooldownV1` (metadata only). `PrReviewCoordinator` serializes per-PR pushes, owns preemption and watchdog state, and is the single admission coordinator for one PR's generations.
6. **`/setup/:appId`, `github_apps.client_secret_enc`, and operator user removal.** The setup route requires a signed-in manager with a claimable workspace and, on `POST`, a signed setup-intent cookie plus hidden token matching the session; an App with `client_secret_enc` runs the App-user authorization whose callback exchanges with the encrypted client secret. Operator user removal records a `removed_logins` tombstone, refuses sole-owner deletion, and audits `user.removed`.

## Attacker profiles that matter
1. **Signed-in user of another workspace** (anyone with a GitHub account can become one) **(owner)** — primary attacker for IDOR, privilege escalation (member→admin/owner), cross-tenant reads/writes.
2. **Unauthenticated internet caller** — webhook endpoint, OAuth callback, `/setup/:appId`, `/mcp` OAuth endpoints, billing/Ops intake, healthz, static assets.
3. **PR author / commenter** on a repo with an installed App — prompt injection, shell injection via branch names/paths, trigger abuse, attempts to exfiltrate provider keys or installation tokens from the sandbox, or forge Check/approval/thread resolution.
4. **Lower-privileged member inside a workspace** escalating to admin/owner actions (BYOK keys, App settings, members, MCP tokens).

## Existing controls (from code)
- Per-App webhook HMAC verification, body size limit, soft-deleted/disabled App 404, maintenance 503.
- Secretbox AES-GCM with AAD binding ciphertext to `table.column:rowId` (App credentials, BYOK keys, `github_apps.client_secret_enc`, `ops_control_plane_keys.secret_enc`, hashed MCP tokens).
- Strict CSP (`src/worker/security-headers.ts`): `form-action 'self' https://github.com` exact-origin pinning, no `unsafe-inline` script-src, per-response nonce/hash, `frame-ancestors 'none'`.
- Credential payload to runner only over stdin; never env/argv/logs (`packages/shared/src/credential-payload.ts`); secret-shape and exact-value redaction (`src/pipeline/redact.ts`).
- Workspace gate classifies principal (member / invitee / outsider / operator-granted / operator-denied) before dispatch; support grants are time-boxed and read-only; the workspace gate records audit events for operator access (`support.read`, `support.forbidden`, `support.denied`), not for ordinary member requests. SPA shell loads (`serveSpaIndex`, `src/worker/spa-dispatch.ts`) check support access without recording an audit event.
- Fail-closed when bindings or secrets are missing; safe same-origin Referer redirects.
- One-shot sandbox per attempt, no secrets baked into the image; purpose-scoped installation grants (`sandbox-read` vs `review-write`) with returned-capability assertions.
- Remote MCP: bearer tokens hashed at rest, single-use OAuth codes, PKCE S256 required, per-request CSRF cookie on authorize, `mcp:read`/`mcp:write` scope enforcement, 10-token cap, Pro plan gate on SaaS.
- `/setup/:appId` and manifest flow: signed CSRF state cookie (`__Host-mstar-manifest-state`) and encrypted hold cookie (`__Host-mstar-manifest-hold`), single-use, session-bound; setup intent cookie + hidden token required on `POST`.
- Ops control plane: HMAC-SHA256 over method/path/actor/exact body, 300 s window, 5 active keys, self-hosted 404, fail-closed 503.
- Billing: HMAC-SHA256 over exact received bytes, 300 s window, livemode admission fail-closed, body caps, self-hosted 404 before DB work.
- Operator user removal: `removed_logins` tombstone refuses sign-in, sole-owner guard refuses deletion, `platform_audit_events` row.
- Review-result signals leave Inspector through a closed envelope: every field is
  a closed enum or a shape-checked identifier (`review-result/v1`), so no error
  text, stack trace, runner output, path, branch name, login, workspace/target/bot
  id, token or URL can enter it, and the monitoring consumer owns every
  human-readable sentence. The outbox row is a snapshot of identifiers only; the
  triggers that write it cannot throw on a valid row, so a malformed source is
  refused by the sender (`failed` / `invalid-row`) rather than at the write point.
- The signal receiver is the optional Cloudflare Queue producer binding
  `REVIEW_SIGNAL_QUEUE`: absent = the lane is off, and the message body is the
  same closed `review-result/v1` envelope with no token or URL attached, never
  logged. The seven-day backfill selects only facts already durable in D1 and reports every
  historical signal as `app_version: "unknown"` — no version is inferred from a
  deploy date.

## Out of scope / accepted risk
- **Users listed in `PLATFORM_OPERATORS` are fully trusted** **(owner)**: issues that require operator status are accepted. Non-operators reaching operator functions, or a support grant exceeding read-only scope, remain in scope.
- **Cloudflare and GitHub platform weaknesses** **(owner)**.
- In scope (not ruled out by the user): DoS / provider-cost abuse, prompt injection that only changes review wording or verdict.

## Finding tags
- `Component`: one of the components above.
- `Deployment mode`: `saas`, `self-hosted` or `both`.
- `CWE`: e.g. `CWE-639`.

## Code facts relevant to the sandbox
- **Egress is flag-gated by `platform.llm_proxy_enabled`** (`src/pipeline/sandbox.ts`, `src/dashboard/runtime-config-store.ts`; default stays `false`). When ON, `SandboxV1.provision` starts the container with `enableInternet: false` and registers `interceptOutboundHttps` handlers BEFORE `start()`: `llm-proxy.internal` → `LlmProxyGateway`; `github.com` / `api.github.com` → `EgressPassThroughGateway`; and — when `REVIEW_INPUT_ACCOUNT_ID` is configured — a scoped `<REVIEW_INPUT_ACCOUNT_ID>.r2.cloudflarestorage.com` → `EgressPassThroughGateway` rule restricted to `GET` requests under `/REVIEW_INPUT_BUCKET_NAME/review-input/`, `review-input-manifests/` and `review-input-chunks/`. `LlmProxyGateway` is the zero-key boundary: the container holds only a capability token; the Worker verifies the frozen declaration (digest, expiry, call budget, provider/model/endpoint allowlist, DO and D1 revocation), swaps in the App's real upstream key from D1 and forwards with redirects disabled, rotating the per-App key pool through `KeyCooldownV1` on pre-first-byte failures. `EgressPassThroughGateway` accepts only `https:` requests whose exact hostname matches its configured host (no userinfo, no custom port), enforces the R2 GET-only bucket-prefix scope with traversal/encoding-smuggling rejection, forwards allowed requests with `redirect: "manual"`, and never rewrites or injects credentials. A malformed R2 configuration, missing gateway export or intercept failure fails closed before `start()`.
- **Fallback posture when the flag is OFF:** `container.start({ enableInternet: true })` with zero intercepts and the prior environment output. The `sandbox-image/Dockerfile` host allowlist is documented, not enforced. An injected agent can reach arbitrary hosts, so anything in the sandbox (provider keys in the runner's memory, the read-only token) is exfiltratable if the agent can read it. The lockdown stays flag-gated until the provider-host inventory has an SSOT and staging verifies TLS/CA interception.
- GitHub App permissions (docs/deploy.md, fresh-App contract): Contents/Pull requests/Issues/Checks **write** for the Worker only; sandbox tokens are repository-scoped **read-only** (`contents`, `metadata`, `pull_requests: read`). A write-scoped token reaching the sandbox would be a boundary break.

## Open questions
- Is the flag-OFF open-egress fallback an accepted risk for provider keys exposed to the review agent by design?
