<div align="center">

<img src="assets/logo.svg" alt="Morning Star Inspector" width="96">

# [Morning Star Inspector](https://github.com/btspoony/mstar-inspector)

Self-hosted GitHub App for automated PR reviews

English / [中文](README_CN.md)

[![CI](https://img.shields.io/github/actions/workflow/status/btspoony/mstar-inspector/ci.yml?branch=main&style=flat-square&label=CI&labelColor=black)](https://github.com/btspoony/mstar-inspector/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-white?labelColor=black&style=flat-square)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/btspoony/mstar-inspector?color=c4f042&labelColor=black&style=flat-square)](https://github.com/btspoony/mstar-inspector/commits/main)

</div>

**mstar-inspector** is a self-hosted GitHub App that reviews pull requests the
moment they open or update. Each review runs as a real multi-seat coding-agent
session inside an isolated Cloudflare Sandbox container, posts its result as a
single upserted comment on the PR, and stores structured findings in D1 for
later analysis.

- **Multi-App from one deployment** — register any number of GitHub Apps through the dashboard; each gets its own webhook URL (`/webhook/<workspaceId>/<appId>`), encrypted credentials, BYOK provider keys, and model chain
- **Isolated execution** — every review runs in a one-shot Cloudflare Sandbox container (clone → review → destroy), with no secrets baked into the image
- **Structured results** — reviews emit a `mstar.review/v1` envelope (verdict + classified findings) stored in D1, so dedup, recurrence, and health analytics are possible later
- **Retained finding lifecycle** — unresolved findings survive across rounds: each round re-verifies them against the current code and discussion, reports the outcome in the same overall comment, and automatically resolves only the Inspector-owned review threads it can prove are its own and positively fixed (a finding's *addressed* disposition is never equated with a *resolved* GitHub thread)
- **Per-repository trigger modes** — set **Review trigger** on the repository's **Review configuration** tab, or on **All repositories** for the workspace default: `open` (`opened` and `ready_for_review`), `every_push` (default — those plus `synchronize` and `reopened`) or `manual` (never auto); in every mode a PR comment that @mentions the App's bot (`@your-app-slug`) from the PR author or the repo owner (re-)starts a review; a PR opened by a bot account — any login ending in `[bot]` — follows the workspace **Bot PR mode** under **Workspace Settings → Configuration**: `ignore` (default), `allow_list` (only listed external bot logins), or `all` (all external bot PRs), while this App's own bot account and bot comments are always excluded
- **Review rules and scope** — custom review rules, ignored path globs, target-branch filters, and review output language, with workspace defaults and per-repository overrides; when every changed file is ignored and no recheck is pending, the review short-circuits with zero model calls
- **Protected in-repo instructions** — `.mstar-inspector.md` or `.github/mstar-inspector.md` is loaded strictly from the PR base commit SHA (never the PR head or worktree), bounded and secret-redacted, and fails open when absent or unreadable
- **Actionable review output** — PR comments include a collapsible **Fix prompt for AI coding agents** section, and finding feedback (`helpful` / `false_positive` / `intentional` / `noisy_style`) can be promoted into workspace or repository rules; **Quality Insights** reports truthful lifecycle, recheck, cost, category, hotspot, per-bot, and feedback precision metrics
- **Rerun entries and static badge** — workspace App managers can rerun the current PR head in one click from the PR detail page, and review comments carry a static `[Rerun review]` link to the same confirmation page
- **Remote MCP** — a stateless `/mcp` server for MCP clients with OAuth 2.1 PKCE browser connect or workspace bearer tokens and ten workspace-scoped tools; Pro-gated on SaaS and fully open on self-hosted
- **Plans** — on SaaS, Free workspaces are capped at five members, Pro workspaces have unlimited members, and Remote MCP requires Pro; self-hosted deployments run on the uncapped `unlimited` plan
- **Fail-closed by design** — a paused App blocks new reviews (including their model runs), publications and line-comment creation; only the bounded [recovery exceptions](docs/deploy.md#lifecycle-recovery-7111) may still finish already-authorized work, and only for an otherwise active App. Every App must bring its own provider keys and model chain: a misconfigured App's reviews fail loudly, never on someone else's credentials

## Architecture

```mermaid
flowchart LR
    D["Dashboard SPA<br/>register Apps · BYOK keys · model chain"] -->|"encrypted per-App credentials"| DB[("D1 store")]
    GH["GitHub webhook<br/>POST /webhook/:workspaceId/:appId"] --> WH["verify signature<br/>with that App's secret"]
    WH --> Q[("Queue")]
    Q --> CO["Consumer"]
    CO --> SB["Sandbox container<br/>clone → multi-seat agent review"]
    SB --> CM["single upserted PR comment<br/>+ advisory Check Run"]
    SB --> DB
```

One deployment serves any number of GitHub Apps. Each App is registered
through the dashboard and brings its own encrypted credentials, provider keys
(BYOK) and model chain, stored in D1 — there are no shared review credentials
at the deployment level. Incoming webhooks are routed by workspace and App
(`/webhook/:workspaceId/:appId`), reviews run one-at-a-time in one-shot
Sandbox containers, and every result is stored
structurally (`mstar.review/v1`) in D1 for dedup, recurrence and health
analytics.

The deployment shape is a single switch: `DEPLOYMENT_MODE` — `self-hosted`
(the `wrangler.jsonc` top-level default, for your own copy) or `saas` (this
repo's own multi-tenant service). There is no code-level default: an unset or
misspelled value fails loud at startup. You almost certainly want
`self-hosted`; the other shape is documented for operators in
[`docs/deploy.md` § Deployment mode](docs/deploy.md#deployment-mode-deployment_mode).

## Quick start

Deploy a pinned release to your own Cloudflare account:

> Prerequisites: a [Cloudflare](https://developers.cloudflare.com/workers/) account (Workers + D1 + Queues + Containers), a GitHub account, and [Bun](https://bun.sh) ≥ 1.4.0 locally. The full runbook — Cloudflare resource setup, D1 migrations, secrets inventory, go-live checklist — lives in [`docs/deploy.md`](docs/deploy.md).

1. **Pin a released version** — published releases are tagged (see the [Releases page](https://github.com/btspoony/mstar-inspector/releases)); deploying a tag gives you that exact source, and the sandbox container image is rebuilt from that checkout at deploy time:

   ```bash
   git clone https://github.com/btspoony/mstar-inspector && cd mstar-inspector
   git checkout <tag>          # e.g. v1.0.0
   bun install
   ```

2. **Create your Cloudflare resources** and render a local config — the tracked `wrangler.jsonc` is a public placeholder template (`__STAGING_KV_ID__`, `__STAGING_D1_ID__`, plus the production placeholders); never edit real ids into it. Keep them in a gitignored `wrangler.local.jsonc` instead:

   ```bash
   wrangler queues create review-queue
   wrangler queues create review-dlq
   wrangler queues create review-signal-queue
   wrangler kv namespace create IDEMPOTENCY_KV   # new id → STAGING_KV_ID
   wrangler d1 create mstar-inspector-db         # new id → STAGING_D1_ID
   wrangler r2 bucket create mstar-inspector-review-input   # private R2 bucket → wrangler.jsonc r2_buckets

   export STAGING_KV_ID=<your-32-hex-kv-id>
   export STAGING_D1_ID=<your-d1-uuid>
   bun scripts/render-wrangler-config.ts --out wrangler.local.jsonc
   ```

   This repository's own CI reads six GitHub Actions Variables — `STAGING_KV_ID`, `STAGING_D1_ID`, `PROD_KV_ID`, `PROD_D1_ID`, `PROD_ROUTE_HOST`, `PROD_ZONE_NAME` — and renders `./wrangler.deploy.jsonc` per deploy; see [`docs/deploy.md` § Wrangler config template and rendering](docs/deploy.md#wrangler-config-template-and-rendering).

3. **Apply D1 migrations and open the review routing gate** — a fresh deployment reads `review.route.workflow` as `off`, so every queue delivery is refused until this idempotent gate SQL has run against the database:

   ```bash
   wrangler d1 migrations apply mstar-inspector-db --remote --config wrangler.local.jsonc
   bunx wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --file scripts/review-route-gate.sql
   ```

4. **Set the Worker secrets and R2 review-input configuration** (Worker-level names, direct — no GitHub Secrets involved; values: two `openssl rand -base64 32`, plus a GitHub **OAuth App** whose callback is `{origin}/dashboard/oauth/callback`). The review GitHub App is NOT a Worker secret — it gets registered per-App through the dashboard later. Admission signing also requires the private R2 bucket from step 2: set the two R2 presign Worker secrets below, and set the `REVIEW_INPUT_ACCOUNT_ID` and `REVIEW_INPUT_BUCKET_NAME` `vars` in the rendered `wrangler.local.jsonc` (not in the tracked `wrangler.jsonc` template; `REVIEW_INPUT_ACCOUNT_ID` is blank by default and `REVIEW_INPUT_BUCKET_NAME` already names the bucket) — see [`docs/deploy.md` § R2 review-input bucket prerequisite](docs/deploy.md#r2-review-input-bucket-prerequisite):

   ```bash
   wrangler secret put GITHUB_OAUTH_CLIENT_ID --config wrangler.local.jsonc
   wrangler secret put GITHUB_OAUTH_CLIENT_SECRET --config wrangler.local.jsonc
   wrangler secret put DASHBOARD_SESSION_SECRET --config wrangler.local.jsonc
   wrangler secret put DASHBOARD_ENCRYPTION_KEY --config wrangler.local.jsonc
   wrangler secret put R2_PRESIGN_ACCESS_KEY_ID --config wrangler.local.jsonc
   wrangler secret put R2_PRESIGN_SECRET_ACCESS_KEY --config wrangler.local.jsonc
   ```

5. **Build, deploy, verify** — `/healthz` reports the deployed version, so you can confirm the tag you pinned is what's running:

   ```bash
   bun run build:spa        # required — the SPA assets are not committed
   wrangler deploy --config wrangler.local.jsonc   # also builds/pushes the sandbox container image
   curl https://<your-worker>/healthz   # {"ok":true,"version":"vX.Y.Z"}
   ```

   `wrangler deploy` takes `DEPLOYMENT_MODE` from the top-level `vars` in
   `wrangler.jsonc` (`self-hosted`) — correct for a self-hosted copy. See
   [Architecture](#architecture) for the deployment-shape switch.

   No allowlist is needed: sign-in is open to any GitHub login, and the first
   person in creates a workspace and becomes its owner — see
   [`docs/deploy.md`](docs/deploy.md) § 6.

6. **Sign in and create a GitHub App** — visit `https://<your-worker>/dashboard`, sign in with GitHub, and follow the **Create GitHub App** manifest flow. It creates the GitHub App on your account with a per-App webhook URL of the form `{origin}/webhook/<workspaceId>/<appId>`, stores the PEM and webhook secret encrypted in D1, and shows you the exact webhook URL to set.

7. **Configure the Bot** — open the dashboard Bot page (`/dashboard/<workspaceRef>/bots/<botId>`), add the provider API key(s) the review model needs (BYOK, encrypted in D1) and a model chain. The App's GitHub identity settings (name, client id/client secret, webhook, visibility) live separately on `/dashboard/<workspaceRef>/apps/<appId>?tab=settings`. A Bot without these fails its reviews closed — see [Per-App configuration](#per-app-configuration).

8. **Add a repository** — open **Repositories** and choose **Add repository**. Pick the App, confirm its installation, and add the repository to review. A new repository inherits the current **All repositories** defaults (a fresh workspace starts with reviews on and trigger mode `every_push`). A pull request in a repository you have not added is answered `200` and starts no review: nothing is enqueued and no pull-request ledger row is written.

9. **Open a PR** — open or update a pull request in that repository. Change **Review trigger** on that repository's **Review configuration** tab, or on **All repositories** for the workspace default. On `manual` the pull request alone starts nothing; a comment by the pull-request author or a repository owner that @mentions the App still does.

   The review runs in a sandbox container and its result appears as one comment on the PR (upserted — no comment spam across force-pushes).

## How reviews work

- **Per-App routing**: GitHub delivers webhooks to `POST /webhook/:workspaceId/:appId`. The Worker resolves the workspace and App, verifies the signature with that App's own decrypted secret, and enqueues a review job tagged with the App's identity. There is no other review entry point.
- **Bot-PR policy**: bot-authored PRs are classified against the workspace policy read live alongside target settings: `ignore` (default) skips all `[bot]`-authored PRs, `allow_list` admits only external `[bot]` logins on the workspace allowlist (up to 50 entries), and `all` admits all external bot PRs. This App's own bot login (`<appSlug>[bot]`) is always excluded, bot senders are always ignored on comments, and an unsynced App slug fails closed under `allow_list` or `all`. The policy applies to both PR auto-triggers and human-authored bot-mention comment triggers on bot-opened PRs.
- **Owner allowlist**: retired. `0057` moved it onto the target and `0067` dropped `allowlist_enabled` and `target_owner_allowlist`. A delivery is not refused because of its repository owner. See [`docs/deploy.md` § Check gate, and the retired owner allowlist](docs/deploy.md#check-gate-and-the-retired-owner-allowlist).
- **GitHub App visibility**: an App's public/private state has no API field, so the metadata refresh probes it anonymously (`GET /apps/{slug}`: `200` public, `404` private; any other answer keeps the stored value; an App never probed reads `unknown`) and caches the answer as `github_visibility`. A `404` also answers for a missing or renamed slug, so `private` is a UI hint. Admission never reads the cache.
- **Queue → Sandbox**: a Cloudflare Queue consumer clones the PR inside a one-shot Sandbox container and runs a multi-seat agent session — see [Agent runtimes](#agent-runtimes).
- **Purpose-scoped credentials**: the Worker mints two installation grants from one auth point, each restricted to the one repository. The Sandbox always receives the `sandbox-read` grant (`contents: read`, `metadata: read`, `pull_requests: read` — the last covers the `gh pr diff` step, which runs with exactly this token) and the Worker asserts the *returned* capabilities before use, so a broader or unscoped token fails closed and never reaches a review container. GitHub writes ride a separate `review-write` grant.
- **Permissions**: the App manifest requests `contents: write`, `metadata: read`, `pull_requests: write`, `issues: write`, `checks: write`. `contents: write` exists for exactly one Worker-only purpose — resolving positively verified, Inspector-owned review threads — and grants no model, push, merge or code-write authority. `checks: write` exists for the advisory review Check Run only.
- **Advisory Check runs**: an eligible review appears as an in-progress Check Run named `mstar-inspector review` on the reviewed commit, then terminalizes to `success` or `failure`. A `success` conclusion means the review **was published and met the target's review gate** — its verdict is one of the target's passing verdicts and its tally score is at least the target's floor. The gate is the target's effective `check_min_score` and `check_pass_verdicts` (the workspace defaults when the target inherits that gate bit; a NULL workspace floor reads as 80). A target that overrides the gate bit uses its own floor, whose column default is still the historical 80. A review passes the gate only when its verdict is one of the passing verdicts (`ship it` by default) and its score reaches that floor. A confirmed degraded publication, an unconfirmed publication, an execution failure, or a published review that misses the gate is `failure`. A conclusion is **never** an approval, a merge gate or a `REQUEST_CHANGES` equivalent, and the app never requests either. Conclusions are decided from persisted publication proof plus the applied review, not from the code path. Check failure never blocks or delays the review itself. The summary states which case it is — a gate failure names the verdict, score, floor and allowed verdicts. The Check Run carries `details_url` = `${public_origin}/dashboard/${encodeURIComponent(workspaceRef)}/repos/${encodeURIComponent(targetId)}?tab=pull-requests&pr=${owner}/${repo}/${prNumber}` (no `&rerun=1`, no token, secret or execution state) only when `dashboard.public_origin` resolves non-null, an active target row exists for the App and repo, and either the workspace does not enable `suppress_public_repo_badge` or the PR ledger row proves `repo_private = 1` (fail-closed: missing, `NULL` or `0` `repo_private` omits it); otherwise `details_url` is omitted. Branch protection stays **user-controlled** — this app does not configure, require or recommend a required status check.
- **Two runs of one Check name are possible**: local attempt fencing is not external exactly-once (RL-12). If a create attempt is unconfirmed — the response was lost, or a refusal landed after the request was dispatched — that attempt is settled **read-only** by recovery: it adopts and terminalizes, and never creates a second run. `external_id` is correlation, not a server-side idempotency key, so a **later attempt for the same commit** (a fresh generation with its own `external_id`) creates its own run rather than adopting the earlier one. GitHub then shows **two runs of `mstar-inspector review`** for that commit, and the **newest applicable attempt** is authoritative — it carries the latest persisted proof. Duplicate runs are not a duplicate review and are never a reason to publish twice.
- **Addressed is not resolved**: a finding is `addressed` from typed code evidence; a GitHub thread is `resolved` only after the Worker proves the thread is its own (opaque Inspector association plus the App's authenticated identity), re-checks the reviewed HEAD and the exact conversation it inspected, and receives a confirmed `isResolved` from GitHub. Failures, ambiguity and stale context keep the row open and visible instead of claiming a resolve.
- **Crash-safe publication**: the complete publication payload is staged privately in D1 before any GitHub mutation. If a crash or API failure interrupts the send or the subsequent database apply, the 15-minute cron reconciler completes it from that journal — or retries an already-authorized thread resolution — without re-running the paid review, with bounded retries and a visible terminal give-up state. Contract: [`docs/specs/feature/review-lifecycle.md`](docs/specs/feature/review-lifecycle.md) §7.

> The lifecycle, credential and recovery behavior above is covered by the implementation's scoped behavioral tests and static checks. Live GitHub / GitHub App behavior — the returned installation grant and remote thread resolution in particular — is **not** verified in this repository: no live scoped run was authorized (spec §7.13).

## Review rules, scope and in-repo instructions

Each review target resolves four fields independently — the workspace holds defaults under **All repositories** → **Review configuration** (**Review rules and scope**), and each repository's **Review configuration** tab can override or restore inheritance per field:

- **Custom review rules** — free-form review instructions injected into the review prompt (up to 4,000 characters).
- **Ignored path globs** — diff blocks and findings matching a glob (`*`, `**`, `?`; linear-time matching) are filtered out; when every changed file is ignored and no recheck is pending, the review short-circuits with zero model calls.
- **Target-branch filter** — a non-empty list of branch patterns restricts `pull_request` auto-triggers to matching base branches (`*`, `**`, `?` globs); an empty list admits every branch. Comment mentions and Check rerun requests are unaffected.
- **Review output language** — `auto` (default), `en`, `zh-CN`, `ja`, `ko`, `es`, `fr`, or `de`.

**Protected base-branch in-repo instructions:** `.mstar-inspector.md` or `.github/mstar-inspector.md` is read strictly from the PR **base commit SHA** — never the PR head branch or worktree — with allowlisted paths, bounded size, surrogate-safe truncation, and secret redaction. The file is injected as a fenced `<repo_base_review_rules>` block subordinate to workspace rules and the output schema, and is fail-open when absent or unreadable.

## Feedback, Fix Prompt and reruns

- **Fix Prompt in PR comments** — actionable findings render a deterministic, secret-redacted, fence-safe, size-bounded collapsible **Fix prompt for AI coding agents** section inside the overall review comment, ordered `must-fix` → `should-fix` → `may-fix` (`nit` excluded by default; omitted when no actionable findings exist), with file/line location, title, body excerpt, and verification instructions.
- **Dashboard Copy Fix Prompt** — the PR detail page builds an agent fix prompt from the PR's findings and copies it to the clipboard, with honest copied/failed feedback.
- **Finding feedback** — record or clear one signal per finding: `helpful`, `false_positive`, `intentional`, or `noisy_style`. Feedback is open to all tiers; writing requires a workspace manager, and non-managers see a read-only badge.
- **Dismissal-to-rule promotion** — dismissal signals (`false_positive`, `intentional`, `noisy_style`) become deterministic promotion candidates, and the inline **Promote to rule** panel promotes them into a workspace-default or repository-scoped custom rule or path-ignore glob.
- **One-click rerun** — workspace App managers (`canManageApp`, enforced server-side) can rerun the current PR head from the PR detail page; the `?rerun=1` link opens a confirmation banner and never auto-submits.
- **Static rerun badge** — review comments append a plain `[Rerun review](...)` link (never in the PR description, carrying no token or execution state) that opens the same confirmation page. It is omitted when the operator setting `dashboard.public_origin` resolves to null — on self-hosted an unset value resolves to null (badge omitted), on SaaS an unset value defaults to `https://inspector.mstar.page` while an explicit disable hides it — and the workspace setting **Suppress the rerun badge on public repositories** hides it on public repositories.

## Quality Insights and Remote MCP

- **Quality Insights** — the dashboard **Insights** tab surfaces truthful review metrics over a selected window: lifecycle outcomes (addressed rate, dismissal / noise rate), per-merge-class breakdowns, recheck truthfulness, top recurring categories, hotspot files, Credits spend, cost per addressed finding, and per-bot efficiency. When finding feedback exists, it adds a **Precision** KPI with signal counts (`—` when there is no denominator) and a **Top false-positive categories** table; payloads without feedback render unchanged.
- **Remote MCP at `/mcp`** — a stateless Streamable HTTP MCP server (protocol `2025-03-26`) reachable in both SaaS and self-hosted deployments. MCP clients connect either through an **OAuth 2.1 Authorization Code + PKCE (S256)** browser flow (RFC 9728 protected-resource and RFC 8414 authorization-server discovery, RFC 7591 dynamic client registration) or with a workspace bearer token (`msm_...`) minted under **Workspace Settings → Configuration**. Owners and admins can mint, inspect, and revoke up to 10 active tokens; the plaintext secret is shown once and revocation takes effect on the token's next request.
- **MCP tool set** — ten workspace-scoped tools: eight read-only (`list_repositories`, `list_pull_requests`, `get_pr_review`, `list_open_findings`, `get_fix_prompt`, `get_quality_insights`, `get_review_rules`, `list_feedback_candidates`) and two state-changing (`record_finding_feedback`, `trigger_rerun`). Tokens are scoped to a single workspace; `/mcp` returns `401` with `WWW-Authenticate: Bearer` for missing, invalid, or revoked tokens, and `405` for non-`POST` methods.
- **MCP entitlement** — on SaaS, minting a token and every `/mcp` request require a paid plan (`pro` or `unlimited`); Free workspaces receive `403 { "error": "mcp_requires_pro" }` and the settings page shows a Pro lock instead of the mint form. On self-hosted deployments Remote MCP is fully open (self-hosted resolves to the uncapped `unlimited` plan).

## Agent runtimes

The review runtime is a small port (`AgentRuntime.runReview()` — one method,
in / `mstar.review/v1` out). The review command, seat plan, and structured
findings all come from the [mstar-harness](https://github.com/btspoony/mstar-harness)
plugin; which coding agent executes them is pluggable:

| Runtime | Status |
|---------|--------|
| [omp](https://github.com/oh-my-pi/omp) | **Shipped** — the current adapter (`packages/runner/src/runtime-omp.ts`), all review levels (quick / default / deep) |
| dsh and others | Not yet — the port is the extension point; a new adapter plugs in without touching the webhook / queue / store pipeline |

## Per-App configuration

Everything a review needs is configured **per Bot** on the dashboard Bot page (`/dashboard/<workspaceRef>/bots/<botId>`); the App page (`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`) owns only GitHub identity settings (name, client id/client secret, webhook, visibility). There are no deployment-level provider keys or model-chain knobs to leak between Apps.

- **Provider keys (BYOK)** — encrypted in D1, injected into the review container only from the Bot's own config, through the builtin provider allowlist (currently only `opencode`; legacy stored ids such as Anthropic, OpenAI, Gemini, OpenRouter and Groq still resolve at runtime; `ark` was retired (configure the `volcengine` catalog template) and `cursor` was removed). Other providers can be declared as custom providers on the same page.
- **Model chain** — comma-separated model selectors, first = primary, rest = fallback; an App has a default chain plus optional named chains and per-seat assignments (seats fall back to the default chain). The runner uses the chain as primary/fallback failover — it starts with the primary and switches to the next selector only after a failure, never running models in parallel.
- **Fail-closed** — a chain-less App, or one whose chain references a provider without a configured key, fails its reviews closed with a structured error (visible on the settings page + `review_failures` table) before any sandbox or token work happens. Configure every App before enabling reviews for it.

## Operations

- **Review control** — the target's effective `review_enabled` is the dashboard pause (the workspace default when the target inherits that setting). `github_apps.review_enabled = 0` still pauses that App. There is no deployment-wide brake var. A pause answers 2xx with zero enqueue while the webhook stays healthy. The inventory is [`docs/runtime-configuration.md`](docs/runtime-configuration.md).
- **Failure semantics, rollback, secrets inventory, and the Multi-App go-live checklist** → [`docs/deploy.md`](docs/deploy.md).
- **Cutting a versioned release** → [`docs/release.md`](docs/release.md) and the [Releases page](https://github.com/btspoony/mstar-inspector/releases).

> This repository also runs its own staging and production instances behind automated deploys and a release train. That machinery is operator-facing and documented in `docs/deploy.md` / `docs/release.md`; it is not part of a self-hosted deployment.

## Local development

```bash
bun install
bun run typecheck
bun test
```

- Local `wrangler dev` secrets go in `.dev.vars` and rendered configs go in `wrangler.local.jsonc` / `wrangler.deploy.jsonc` / `.wrangler.env` (all gitignored) — see `.env.example`.
- Review runner CLI (the in-image entry): `bun run review --level <quick|default|deep> --input <json-file>` — prints the `mstar.review/v1` envelope JSON on stdout.
- Sandbox smoke: `bun run scripts/sandbox-smoke.ts` (requires `SMOKE_APP_ID` / `SMOKE_PRIVATE_KEY`; see the file header) — it mints the same repository-scoped **read-only** `sandbox-read` grant the Worker uses and fails closed on any broader returned capability; full runbook in [`docs/deploy.md`](docs/deploy.md#sandbox-smoke).

## Documentation

| Document | What it covers |
|----------|----------------|
| [`docs/deploy.md`](docs/deploy.md) | Deploy docs: Cloudflare resources, D1 migrations, secrets inventory, manual reference steps, Multi-App go-live checklist, rollback — plus this repo's own operator docs (staging/production automated deploys, `DEPLOYMENT_MODE`) |
| [`SECURITY_MODEL.md`](SECURITY_MODEL.md) | Security model: trust boundaries, entry points, assets, sandbox egress lockdown and shipped security controls |
| [`docs/runtime-configuration.md`](docs/runtime-configuration.md) | Runtime configuration inventory: every system/workspace/target/Bot setting, `server_flags`, Worker secrets and deploy-time bindings |
| [`docs/release.md`](docs/release.md) | Release docs: cutting a versioned release (fragment changelog → `release vX` PR → tag + GitHub Release), the first-cut live-verification checklist, failure/recovery paths |
| [`docs/specs/`](docs/specs/README.md) | Behavioral specs behind the implementation (e.g. [`review-lifecycle.md`](docs/specs/feature/review-lifecycle.md)) — the contracts the tests and docs reference |

## License

[MIT](LICENSE)
