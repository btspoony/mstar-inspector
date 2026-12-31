# Deploy — mstar-inspector

> **Primary path: automation.** Merging to `main` deploys automatically via
> [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml): D1
> migrations, secrets injection, `wrangler deploy`, post-deploy smoke, and the
> image-digest record all run in CI. The manual runbook below is retained as
> reference / rollback material.
>
> Status: the ops-config surfaces have landed (queue concurrency cap +
> cron failure sweep + optional alert webhook — SSOT in § Ops config below);
> this runbook documents the full procedure; each deploy fills the
> deployed image digest + deploy date in § Image pins and digest record.
> 2026-08-31: domains/preview surface added (§ Domains and previews).

## Automated deploy (primary path)

Merging to `main` triggers the **Deploy** workflow
([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)):

- **Triggers** — `push` to `main` (skipped for `docs/**`, `.mstar/**`, `*.md`,
  `LICENSE`, `.env.example` — doc-only pushes need no redeploy) and manual `workflow_dispatch`
  (emergency channel, not subject to the path filter). Deploys are serialized
  (`concurrency` group, no cancel-in-progress).
- **Sequence** — `test` job (frozen installs and typecheck) →
  [eight parallel test shards](../.github/workflows/test-shards.yml) on the same commit →
  `deploy` job: image gate → dependency install → `bun run build:spa` → **render
  wrangler config** → account verification → D1 migrations (`--remote`) → orphan-App
  and encryption-key gates → **review-input bucket provisioning** (§ R2
  review-input bucket) → secrets injection (`wrangler secret
  bulk`, required + optional alert) →
  `wrangler deploy` → post-deploy smoke (healthz / cron / digest) → digest
  recorded in the run summary + `deploy-evidence` artifacts (§ Image pins and
  digest record). The rendered config is removed at the end of the job.
- **Failure semantics** — any step failure turns the run red and **stops**
  (no automatic rollback): D1 migrations are forward-only, so a rollback after
  they applied would be a schema mismatch. A red run means a human intervenes
  (see § Rollback); a deploy that succeeded but failed to record its digest
  baseline is also red — the digest is recoverable from the run's
  `deploy-evidence` artifact (see § Image pins and digest record).

### R2 review-input bucket (prerequisite)

The Worker binds a private R2 bucket (`REVIEW_INPUT_BUCKET`) that holds the full
prepared review input as content-addressed 1 MiB chunks
(`review-input-chunks/<sha256>`) plus a small manifest object
(`review-input-manifests/<app>/<owner>/<repo>/<pr>/<head>/<attempt>/<uuid>`).
D1 keeps the manifest key beside the admission decision and the runner summary;
the bytes are verified against the decision's digest on read. Legacy whole-object
keys (`review-input/<attempt>/<uuid>`) remain readable. Both deploy workflows
provision the bucket **before the first version-publishing step** (`wrangler
secret bulk` publishes a version just as `wrangler deploy` does), because a
Worker published against a missing binding fails at runtime rather than at
deploy time.

The sandbox downloads the manifest and its chunks through **short-lived presigned
GET URLs**, so the Worker never streams the full artifact a second time. Two
Worker secrets are therefore required in BOTH environments and the workflows
fail closed before deploying without them:

- `R2_PRESIGN_ACCESS_KEY_ID` and `R2_PRESIGN_SECRET_ACCESS_KEY`: an R2 API token
  with **Object Read Only** on this one bucket. Do NOT use the account API token.
- `REVIEW_INPUT_ACCOUNT_ID` (wrangler var, supplied by the deploy as
  `--var "REVIEW_INPUT_ACCOUNT_ID:${CLOUDFLARE_ACCOUNT_ID}"`) and
  `REVIEW_INPUT_BUCKET_NAME` (wrangler var per environment) build the S3
  endpoint. Missing configuration fails closed at signing time.

This prerequisite is a deployment blocker until the owner provisions the
credentials; it is documented here and never bypassed by code.

- Staging (top-level `wrangler.jsonc`): `mstar-inspector-review-input`.
- Production (`env.production`): `mstar-inspector-production-review-input`.
- The step runs `bunx wrangler r2 bucket create <name> --config ./wrangler.deploy.jsonc` and accepts exactly the
  already-exists answer, so a re-run is a no-op; every other failure aborts the
  deploy. `r2 bucket create` is not documented as idempotent on the pinned CLI,
  which is why the tolerance is explicit rather than assumed.
- The bucket stays **private**: no custom domain, no `r2.dev` endpoint, no
  public access. The Worker's binding and the short-lived presigned URLs are the
  only readers, and an object alone proves neither admission nor payment.
- **Retention and rollback.** The bucket keeps an attempt's bytes until the Worker releases them:
  settlement and cleanup attempt that deletion before any teardown work, and a final row whose delete
  faults keeps its object and pointer durable for the cursor-paged release duty to retry after its
  keyset cursor wraps. The scheduled reconciler also sweeps only objects no row points at and no claim
  fences, once they pass
  `platform.reconcile.artifacts.orphan_retention_ms` (`docs/runtime-configuration.md`). A failed head or
  a rejected delete belongs to that one candidate: the sweep skips it (falling back to per-key deletes
  after a rejected batch) and advances its cursor, so the key returns after the cursor wraps; only a
  page-listing fault ends that lane's pass with its cursor unchanged, so later pages wait for a pass
  that succeeds. An unreadable or degraded reconcile policy read runs no retention-dependent lane —
  backfill, claim retirement and the orphan sweep all wait for a trustworthy window instead of applying
  the default, which can be shorter than the configured one — while the release of a settled row's own
  input still runs.
- **A rollback is NOT lossless once R2-only attempts exist.** A version that predates this storage
  reads only the legacy inline column, so a promoted attempt (inline value cleared, pointer set) is
  snapshot-less to it. While that attempt's deadline is open it only stalls: its object stays private
  and unswept until a version that owns the sweep runs. Once the deadline passes, the old recovery
  pass records a terminal "publication never started" failure and the attempt leaves adoption — a
  conclusion a later forward deploy does NOT resume, because the intact pointer and object cannot
  undo the terminal row the old Worker wrote. Roll back only to an R2-aware version, or forward-fix
  the R2-aware build. If a pre-R2 rollback is unavoidable, drain and verify first: no pointer-backed
  attempt may still owe publication or settlement. The inline column is retained for the legacy
  window; a later release drops it only through a guarded migration that refuses while any legacy
  value remains.
- Manual equivalent for a hand-run deploy:
  `bunx wrangler r2 bucket create mstar-inspector-review-input --config wrangler.local.jsonc` (staging) and
  `bunx wrangler r2 bucket create mstar-inspector-production-review-input --config wrangler.local.jsonc`.

## Production environment

Two Workers, two deploy paths, nothing shared — both in the same Cloudflare
account (`<CLOUDFLARE_ACCOUNT_ID>`):

| | Staging | Production |
|---|---|---|
| Worker | `mstar-inspector` | `mstar-inspector-production` |
| URL | `https://<staging-hostname>` (API/dashboard-attached Workers Custom Domain) | `https://inspector.mstar.page` via the **12 Workers Routes** declared in `env.production.routes` (not a Custom Domain) |
| Deploy trigger | every push to `main` — [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) | the Release workflow **dispatches** [`.github/workflows/deploy-prod.yml`](../.github/workflows/deploy-prod.yml) on a **non-prerelease** tag; a human-published non-prerelease Release triggers it directly, and `workflow_dispatch` on a **tag** ref serves bring-up / rollback — approval follows the test shards (§ Production approval gate and the tag gate) |
| GitHub environment | `staging` | `production` |
| Config block | top level of `wrangler.jsonc` | `env.production` (`wrangler deploy --env production`) |
| D1 (`DB`) | `mstar-inspector-db` (`<staging-d1-id>`) | `mstar-inspector-prod-db` (`<prod-d1-id>`) |
| KV (`IDEMPOTENCY_KV`) | `<staging-kv-id>` | `<prod-kv-id>` |
| Queues | `review-queue` / `review-dlq`; signal `review-signal-queue` | `review-queue-prod` / `review-dlq-prod`; signal `review-signal-queue-production` |
| Container application | `mstar-inspector-sandbox-v2` | `mstar-inspector-production-sandboxv1-sandbox` |

Production is served by **12 Workers Routes**, not a Custom Domain: the
marketing Worker owns `__PROD_ROUTE_HOST__/*` (including bare `/`, which
therefore serves the marketing page in production while staging/self-hosted `/`
serves the SPA root Hero), so a Custom Domain would claim that whole hostname
and the second Worker could not exist. The `env.production.routes` patterns are
`dashboard*`, `_internal_admin*`, `webhook/*`, `api/billing/*`, `api/ops/*`,
`mcp*`, `.well-known/oauth-protected-resource*`,
`.well-known/oauth-authorization-server`, `healthz`, `app-assets/*`,
`index.html` and `setup/*` on `__PROD_ROUTE_HOST__` in the `__PROD_ZONE_NAME__`
zone; Cloudflare resolves the longest match, so each one wins over the
marketing route. The zone must be active and a proxied DNS record for
`__PROD_ROUTE_HOST__` must exist — `zone_name` routes never create one.

The tracked [`wrangler.jsonc`](../wrangler.jsonc) is a public **template**: the
staging/production KV and D1 ids and the production route host/zone are
synthetic placeholders (`__STAGING_KV_ID__`, `__STAGING_D1_ID__`,
`__PROD_KV_ID__`, `__PROD_D1_ID__`, `__PROD_ROUTE_HOST__`,
`__PROD_ZONE_NAME__`), never live Cloudflare coordinates.

### Wrangler config template and rendering

Real resource coordinates enter only at deploy time through
`scripts/render-wrangler-config.ts`, which reads the template and substitutes
the placeholders from environment variables:

| Variable | Scope | Shape |
|---|---|---|
| `STAGING_KV_ID` | repository (or `staging` environment) variable | 32 hex characters — staging `IDEMPOTENCY_KV` id |
| `STAGING_D1_ID` | repository (or `staging` environment) variable | D1 UUID `8-4-4-4-12` — staging `DB` database id |
| `PROD_KV_ID` | `production` environment variable | 32 hex characters — production `IDEMPOTENCY_KV` id |
| `PROD_D1_ID` | `production` environment variable | D1 UUID `8-4-4-4-12` — production `DB` database id |
| `PROD_ROUTE_HOST` | `production` environment variable | bare hostname for the 12 production routes (no scheme or path) |
| `PROD_ZONE_NAME` | `production` environment variable | bare Cloudflare zone name for those routes |

The renderer accepts the JSON + comments subset of `wrangler.jsonc`: `//`
line comments and `/* ... */` block comments are stripped, but trailing
commas, single quotes and unquoted keys are **not** supported; unterminated
strings or block comments fail closed. It validates every required value
fail-closed (missing, empty, whitespace, placeholder, malformed
KV/UUID/hostname), writes valid JSON with mode `0600`, leaves zero placeholder
tokens in the selected output, and never prints injected values:

```bash
bun scripts/render-wrangler-config.ts --env staging --out wrangler.local.jsonc
bun scripts/render-wrangler-config.ts --env production --out wrangler.local.jsonc
bun scripts/render-wrangler-config.ts --env all --out wrangler.local.jsonc
```

`--env` defaults to `staging` and `--out` defaults to `wrangler.local.jsonc`.
`--out` must be a file directly in the repository root (e.g. `wrangler.local.jsonc`
or `./wrangler.deploy.jsonc`) — subdirectory paths and paths outside the repo
are rejected — because Wrangler resolves `main`, `assets`, migrations and
container paths relative to the `--config` file's directory. `--env staging` requires only `STAGING_KV_ID` +
`STAGING_D1_ID` and omits `env.production`; `--env production` requires the
four `PROD_*` values and drops the top-level staging
`kv_namespaces`/`d1_databases` (both restated under `env.production`); `--env
all` requires all six.

Both deploy workflows render `./wrangler.deploy.jsonc` at the repository root
and pass `--config ./wrangler.deploy.jsonc` to every config-bound `wrangler`
invocation (`d1 migrations apply`, `d1 execute`, `deploy`, `secret bulk`,
`deployments list`). In `deploy-prod.yml`, rendering runs after tag identity
and version validation, before D1 migrations. The file stays at the repo root —
never `$RUNNER_TEMP` — because Wrangler resolves `main`, `assets`, migrations,
the container `dockerfile` and `build_context` relative to the `--config`
file's directory. A cleanup step removes it after every run outcome.

For local operator work, export your own values and point `wrangler` at the
rendered file:

```bash
export STAGING_KV_ID=<your-32-hex-kv-id>
export STAGING_D1_ID=<your-d1-uuid>
bun scripts/render-wrangler-config.ts --out wrangler.local.jsonc
wrangler d1 migrations apply mstar-inspector-db --remote --config wrangler.local.jsonc
wrangler deploy --config wrangler.local.jsonc
```

Every operational `wrangler` command in this runbook that reads the Worker/D1
config passes `--config wrangler.local.jsonc`; render `wrangler.local.jsonc`
first with the environment the command targets (`--env staging` for
top-level/staging commands, `--env production` for `--env production`
commands). Resource-creation commands (`queues create`, `kv namespace
create`, `d1 create`) need no rendered config.

`wrangler.local.jsonc`, `wrangler.deploy.jsonc` and `.wrangler.env` are
gitignored; never commit a rendered config.

The two Workers share **no** resource: separate D1, KV namespace, queue pair,
Durable Object namespaces, and container application. Production D1 starts
**empty** — staging data and its dashboard Apps are never migrated; every App
is registered again through the production dashboard's manifest flow, so its
webhook URL points at `inspector.mstar.page` from creation (§ Multi-App
go-live). Production secrets are its own (§ One-time bring-up step 3) — never
copy staging's `DASHBOARD_ENCRYPTION_KEY`.

A tag containing `-` (a prerelease) is never dispatched to production by the
**automated chain** — the Release workflow's dispatch step is guarded on a
version without `-` — and staging verifies those. A **manual**
`workflow_dispatch` on a prerelease tag ref is the supported exception: the
deploy job's guard passes a dispatch through unconditionally, and the first
production bring-up depends on exactly that — against a tag cut **after** this
change ships, because the workflow must exist at the dispatched ref
(§ One-time bring-up step 5). The production workflow has **no `paths-ignore`**;
it runs from the Release workflow's dispatch (the normal path), from a
`release: published` event for a Release published by a human or any actor
other than the repository `GITHUB_TOKEN`, or from a manual `workflow_dispatch`
on a **tag** ref (a dispatch on a branch is refused — § The run's ref is the
deployed checkout). Its job-level guard requires **both** properties on that
release-event path — the Release is not flagged prerelease **and** its tag
carries no `-` — so a prerelease published that way starts a run whose deploy
job is skipped — never a production deploy.

Whatever the trigger, after the tag guard passes, eight read-only test shards
verify the dispatch-time SHA. Only a passing suite requests the owner's
approval on the `production` environment. No deployment step runs and no
`production` secret is injected until approval is granted
(§ Production approval gate and the tag gate). The release→production path is
therefore release-gated **and** human-approved — it never proceeds unattended.

**What an admitted run checks before it mutates.** Two guards sit on the
production path itself, both ahead of its first mutating command:

- **Tag↔version validation.** The `Validate the tag against the checked-out
  version surfaces` step runs directly after `Resolve deploy tag` and before
  `Apply prod D1 migrations (remote)`: it re-runs the repository's own release
  gate (`bun run release:validate -- "$TAG"`,
  `scripts/validate-release-version.ts`) against the checked-out tree, so every
  version surface (`package.json#version`, `src/version.ts`) must carry exactly
  the tag's bare version. A hand-cut or re-pointed `v*` tag whose commit does
  not carry that version — the paths that never pass through the release
  chain's own validation — fails the run **before** any migration or deploy, so
  a tag that lies about its contents never half-mutates production. The
  post-deploy healthz smoke confirms the same identity on the live Worker
  afterwards.
- **Step-scoped secrets and SHA-pinned actions.** No `production` secret sits
  on the job: the job-level `env` carries only the three public variables
  (`CLOUDFLARE_ACCOUNT_ID`, `OAUTH_CLIENT_ID`, `PLATFORM_OPERATORS`). Each
  secret is declared on exactly the steps that consume it —
  `CLOUDFLARE_API_TOKEN` on the wrangler-authenticating steps (account
  verification, D1 migrations, the deploy, both `wrangler secret bulk` steps,
  the post-secret version re-capture), `OAUTH_CLIENT_SECRET` /
  `DASHBOARD_SESSION_SECRET` / `DASHBOARD_ENCRYPTION_KEY` /
  `R2_PRESIGN_ACCESS_KEY_ID` / `R2_PRESIGN_SECRET_ACCESS_KEY` on the
  required-secret preflight and the required-secrets write,
  `DASHBOARD_ENCRYPTION_KEY` alone on the encryption-key gate that proves it
  usable, and `ALERT_WEBHOOK_URL` on its single bind-or-null-delete step —
  never on the job. No step that runs
  third-party
  action code (`actions/checkout`, `oven-sh/setup-bun`,
  `actions/upload-artifact`) therefore has a secret in its environment, and
  those three actions are pinned to commit SHAs — the release tag kept in a
  trailing comment — so a re-pointed upstream tag cannot substitute the code
  that runs beside those secrets.

**Why the dispatch:** a Release published with the Release workflow's
`GITHUB_TOKEN` does **not** create a `release: published` run — GitHub
suppresses workflow events caused by `GITHUB_TOKEN` (`workflow_dispatch` and
`repository_dispatch` are the exempt trigger types) — so the Release workflow
runs `gh workflow run deploy-prod.yml --ref <tag>` itself (no `-f` fields: the
dispatch carries nothing that decides the deploy — the shape comes from the
config and `--var`), and the dispatched run's head SHA is the tag's commit. That step is
fail-fast **after** the tag and Release are created, and it needs `actions:
write` on the release job; the dispatched run is then approved like any other
production run (§ Production approval gate and the tag gate). The
`release: published` trigger stays declared and **does** deploy when a human
publishes a non-prerelease Release in the UI (its job-level guard requires the
Release to be non-prerelease **and** its tag to carry no `-`). The release chain,
the prerelease guard and the Deploy evidence section are in
[`docs/release.md`](release.md).

### The run's ref is the deployed checkout

The production workflow takes **no `ref` input**. It checks out the run's own
**immutable SHA** — `github.sha`, the commit the tag pointed at when the run
was created — not the tag name, and an assertion step before any repository
code runs (install / test / build) fails the run unless the checked-out `HEAD`
equals that SHA. A tag moved during the approval wait can therefore no longer
change what the approved run executes.
A run whose ref is not a tag (e.g. a bare dispatch on a branch) fails with an
`::error::` and a non-zero exit **before any mutating
step**. A production run therefore deploys exactly the commit it was dispatched
on — nothing else can be selected, and nothing can be substituted afterwards —
and a manual `workflow_dispatch` is explicit human
intent: it **may** deploy a prerelease tag, which is how the first production
bring-up happens (§ One-time bring-up step 5).

That structural identity, not a match heuristic, is what makes the
[Deploy evidence](release.md#deploy-evidence-release--deploy-reconciliation)
section's run match on the release tag proof of what shipped — and the
collector states the opposite explicitly (a `- Run identity:` bullet) whenever
no run carries that ref.

### Production approval gate and the tag gate

Two independent layers gate a production deploy. They are not substitutes:
the approval gate decides **who authorizes** a run, the tag gate decides
**which ref shape** may be admitted.

**The approval gate (applied).** The `production` environment carries a
**required reviewers** protection rule with the owner (`<repo-owner>`) as
reviewer (`prevent_self_review: false`), alongside its `v*` **tag**
deployment policy (both applied through the environments API). Every
production run — including the one the release chain dispatches
automatically — **pauses for the owner's approval** before the `deploy`
job starts and before any `production` secret is injected. No production
deploy proceeds unattended.

**The tag gate.** The secrets-free `guard-tag-ref` job runs first (no
`environment`, no secrets, no repository checkout, so no dispatched ref's code
executes in it) and the secret-holding `deploy` job `needs:` it. It asserts
the run is on a **tag** ref, and the environment's `v*` tag policy admits only
tag refs — together with the workflow's own checks (prerelease guard, dispatch
rules, run-ref identity) they constrain the **shape** of an admitted ref.

**The environment marker (applied).** The workflow asserts the
environment **variable** `PROD_ENV_MARKER` (`production`) before its first
mutating step; that proves the **effective** value resolved to `production`,
not which level supplied it — `vars` resolves environment → repository →
organization, so a repository- or organization-level
`PROD_ENV_MARKER=production` satisfies the same assertion, and a run that
resolved repository-level values does **not** fail here. It says nothing about
where a *secret value* came from either, which is not observable from inside
the run — see § One-time bring-up step 3. **Operational rule: never define
`PROD_ENV_MARKER` outside the `production` environment**, so the assertion
stays a bring-up aid rather than a value another scope can satisfy.

**What neither layer constrains.** They do not decide *which commit* a tag may
point at, and an in-workflow check cannot: the workflow that runs is read from
the dispatched tag, so on a repository with write collaborators that file is
itself attacker-controlled. A writer can push a `v*` tag at an arbitrary
commit carrying a modified `deploy-prod.yml` and dispatch it — but such a run
still cannot obtain the `production` secrets without the owner's approval. That
approval gate is the enforceable control for this class of risk, which includes
a tampered workflow and a compromised third-party action inside the workflow.

**What the approval gate does not constrain: the provider credential.** The
approval authorizes *this workflow's job*; it does not reduce the authority of
the Cloudflare API token that job authenticates with. That token is the
staging one reused today (step 3) — an
**account-scoped** token with Workers Scripts / D1 / Workers Containers
**Edit** in the single account both Workers live in (§ CI credentials — token
permissions), and the staging workflow runs repository code with it on every
`main` push. An actor who can merge to `main`, or who compromises the
automation writer, therefore already holds a credential that can replace the
production Worker or mutate production D1 **directly** — no `v*` tag, no
production run and no approval involved. The shared token is therefore an
**accepted residual with no technical mitigation currently applied** (owner
decision, 2026-10-14): neither the tag gate nor the production approval
compensates, because the staging workflow holds the same token on every `main`
push and that path can target production **directly** — without the production
environment approval and without any tag. The **future remedy only** (not
applied today) is to scope the provider credential per environment — a
**production-only token** (ideally in a separate Cloudflare account) with the
same account-level groups (§ CI credentials — token permissions), rotating the
shared one once production has its own. Read the account token as production
authority regardless of how the approval gate is configured.

**Current exposure and the remaining alternative.** Exactly two accounts have
write access — the owner (`<repo-owner>`, a User account) and one automation
account (`auto-wood`). The `default` branch ruleset protects the default
branch (`non_fast_forward`, no deletion, pull request with **0** required
approvals); tags are unprotected. **Trimming write access** for accounts that
do not need it remains the live alternative for shrinking the same surface. A
`v*` tag-creation ruleset is **not available** on this repository: it is owned
by a User account, and keeping the release chain working requires the GitHub
Actions app as a bypass actor, which the API refuses for a user-owned
repository (`422 Actor GitHub Actions integration must be part of the ruleset
source or owner organization`); a restriction without that bypass would block
the release chain's own `git push origin "$TAG"`. It becomes available only by
moving the repository into an organization (then the Actions app can be an
allowed bypass actor) or by switching the release chain's tag push to a
user-attributable token the ruleset bypasses — both larger changes than this
plan, and both rejected for now in favour of the applied approval gate.

### One-time bring-up (operator)

1. **Cloudflare resources** — created once in the deploy account;
   `env.production` of `wrangler.jsonc` references them by id / name:

   ```bash
   wrangler kv namespace create mstar-inspector-prod-IDEMPOTENCY_KV
   wrangler d1 create mstar-inspector-prod-db --location apac
   wrangler queues create review-queue-prod
   wrangler queues create review-dlq-prod
   wrangler queues create review-signal-queue-production
   ```

   **The D1 primary region is fixed at creation.** `wrangler d1 create`
   takes a `--location` hint (`weur` / `eeur` / `apac` / `oc` / `wnam` /
   `enam`) and Cloudflare cannot change it afterwards; this account's
   `mstar-inspector-prod-db` was created in **APAC**. A locality requirement
   (the data must sit near the Workers traffic) therefore means creating a new
   database and re-pointing `PROD_D1_ID` at it — not altering this one; so
   choose the location deliberately at create time (`--location apac`).

   Then apply the migration chain to the new D1
   (`wrangler d1 migrations apply mstar-inspector-prod-db --remote --env
   production --config wrangler.local.jsonc`, forward-only — the same chain as
   staging). `--env production`
   is not optional: the production database is declared only inside the
   `env.production` block of `wrangler.jsonc`, so without it the command
   resolves the top-level (staging) database.

2. **GitHub environment `production`** — Settings → Environments. On this
   repo the environment is **already configured with a deployment policy that
   allows `v*` tags only** (no branch policies) **and a required reviewers
   protection rule** (reviewer: the owner `<repo-owner>`,
   `prevent_self_review: false`), both applied through the environments API.
   That is what the production
   workflow needs: a branch-only policy (staging's `main` policy is the
   example) rejects a tag-ref deployment, while an unrestricted environment
   would let a branch dispatch start the secret-bearing job before the
   workflow's own tag gate. The required reviewer makes every admitted run
   pause for the owner's approval before the `deploy` job runs (§ Production approval
   gate and the tag gate). When mirroring this chain on a fork, create the
   environment with that same `v*` **tag** policy and the reviewer rule. Keep
   that policy: it
   refuses a non-tag ref before any `production` secret is injected, and it
   still admits every `v*` release, prerelease and rollback tag. The policy is
   defense in depth — the workflow's own ref gate (§ The run's ref is the
   deployed checkout) is the structural check that a policy change cannot
   remove. § Production approval gate and the tag gate states what those layers
   do not protect against — and which risk the approval controls versus which
   one only a per-environment provider credential can close.

3. **Variables and secrets** — the repository **variables**
   `CLOUDFLARE_ACCOUNT_ID` (`<CLOUDFLARE_ACCOUNT_ID>`), `OAUTH_CLIENT_ID` and
   `PLATFORM_OPERATORS` are shared by both environments (an environment-level
   value overrides the repository one); the deployment additionally reads the
   six wrangler-template variables (`STAGING_KV_ID`, `STAGING_D1_ID`,
   `PROD_KV_ID`, `PROD_D1_ID`, `PROD_ROUTE_HOST`, `PROD_ZONE_NAME`, § Wrangler
   config template and rendering) and the `production`-only `PROD_ENV_MARKER`.
   The **secrets** are per-environment, so every one of the five required
   Worker secrets must also exist under `production`:

   | Name | Kind | Value |
   |---|---|---|
   | `CLOUDFLARE_API_TOKEN` | secret | CI credential, never injected into the Worker — **the account-level token is reused from staging, and that residual is accepted** (owner decision, 2026-10-14): Cloudflare has no per-script scoping for Workers Scripts, so staging and production cannot be separated inside the one account both Workers live in, and **no technical mitigation is currently applied** — neither the release/tag gate nor the required reviewer on the `production` environment compensates, because the staging workflow holds the same token on every `main` push and can target production directly. Future remedy only if the decision is revisited: a production-only token (ideally in a separate Cloudflare account) with the same account-level groups, then rotate the shared one (§ CI credentials — the account-scoped authority it carries is not mediated by the approval gate: § Production approval gate and the tag gate) |
   | `OAUTH_CLIENT_SECRET` | secret | **copy** the secret of whichever OAuth App production's `OAUTH_CLIENT_ID` names — the shared App by default, or production's own App (step 4) — it is a provider credential, not a generated value |
   | `DASHBOARD_SESSION_SECRET` | secret | **new** random (`openssl rand -base64 32`) |
   | `DASHBOARD_ENCRYPTION_KEY` | secret | **new** random (`openssl rand -base64 32`) — production D1 starts empty (step 1) |
   | `R2_PRESIGN_ACCESS_KEY_ID` | secret | R2 API token access key id scoped to **Object Read Only** on the review-input bucket (not the account API token); required in both environments; missing fails presigned URL signing closed (§ R2 review-input bucket) |
   | `R2_PRESIGN_SECRET_ACCESS_KEY` | secret | matching R2 API token secret key; required in both environments |
   | `ALERT_WEBHOOK_URL` | secret | optional; generic alert webhook for the ops sweep; unset = log-only alerting (§ Ops config) |
   | `BILLING_HANDOFF_URL` / `BILLING_GATEWAY_SECRET` (operator-managed) | secret | managed per environment in the deployment's secret store; never in GitHub Secrets and never written or `null-delete`d by the deploy workflows. `BILLING_HANDOFF_URL` is the absolute https browser handoff endpoint; `BILLING_GATEWAY_SECRET` signs handoff payloads and verifies inbound catalog and event webhooks. The inbound catalog/event webhooks require only `BILLING_GATEWAY_SECRET` plus DB; subscription command/handoff routes and the tenant catalog read (`GET /dashboard/:workspaceRef/api/billing/catalog`) require both `BILLING_HANDOFF_URL` and `BILLING_GATEWAY_SECRET`. Missing configuration fails closed with `503 billing_gateway_unconfigured` |

   **Resolution order — environment, then repository, then organization.**
   GitHub resolves `secrets.X` for a job under `environment: production` as
   the `production` environment secret if one exists, else a **repository**
   secret of the same name, else an organization secret. A
   `DASHBOARD_SESSION_SECRET` left at the repository level alone would
   therefore satisfy the prod job silently — its session payload carries no
   host binding, so staging-issued cookies would verify on production, and
   reusing `DASHBOARD_ENCRYPTION_KEY` would break the per-instance envelope
   isolation. The workflow's non-emptiness assertions (`:?required`) cannot
   see this: they check a value is present, never where it came from.

   **The applied guard, and what it cannot prove.** The workflow asserts the
   environment variable `PROD_ENV_MARKER` (`production`) before its first
   mutating step; that proves the **effective** value resolved to
   `production`, not which level supplied it — `vars` resolves environment →
   repository → organization, so a repository- or organization-level
   `PROD_ENV_MARKER=production` satisfies the same assertion. **Never define
   `PROD_ENV_MARKER` outside the `production` environment**
   (§ Production approval gate and the tag gate). Secret **provenance** is
   still not observable from inside the run: a same-named repository-level
   secret is indistinguishable from the environment one by any assertion the
   workflow can make. Confirm at bring-up — and on any later secret rotation —
   that the five required secrets above (`OAUTH_CLIENT_SECRET`,
   `DASHBOARD_SESSION_SECRET`, `DASHBOARD_ENCRYPTION_KEY`,
   `R2_PRESIGN_ACCESS_KEY_ID`, `R2_PRESIGN_SECRET_ACCESS_KEY`) are defined
   under **Settings → Environments → `production` → Secrets**, not merely at
   the repository level; and if a repository-level (or organization-level)
   fallback ever fired, **rotate the affected credentials** — the session
   secret invalidates the cookies it signed, the encryption key needs the
   stored App credentials re-encrypted, and the R2 presign pair must be
   re-minted — because the two environments would have shared them.

4. **Production OAuth callback — required before the first production
   login.** The dashboard derives its callback from the request origin
   (`src/dashboard/index.ts` builds it as
   `new URL(request.url).origin + "/dashboard/oauth/callback"`), so on
   `https://inspector.mstar.page` the login flow sends GitHub
   `https://inspector.mstar.page/dashboard/oauth/callback`. That URL must be
   authorized on whichever OAuth App production's `OAUTH_CLIENT_ID` /
   `OAUTH_CLIENT_SECRET` belong to; no other value makes production login
   succeed. Pick one route and apply it before the first login:

   - **Shared App (current default)** — add
     `https://inspector.mstar.page/dashboard/oauth/callback` as a **second**
     callback URL on the staging dashboard OAuth App (GitHub allows several)
     and keep the repository-shared `OAUTH_CLIENT_ID` with the copied
     `OAUTH_CLIENT_SECRET` (step 3). No code or config change is needed.
   - **Production-only App** — create a separate OAuth App for production,
     register `https://inspector.mstar.page/dashboard/oauth/callback` on it,
     and set **environment-level** `OAUTH_CLIENT_ID` (variable) and
     `OAUTH_CLIENT_SECRET` (secret) under `production`; those override the
     repository-level values. Copy **that App's** secret — never generate one
     (step 3).

   Callback matching is **host-bound**: the registered URLs (and the wildcard
   toggle GitHub exposes per URL) permit subdomains and subdirectories of the
   registered host only, so a callback registered on the staging host can
   never match production, nor the reverse — the staging host and `mstar.page`
   are different registrable domains and no wildcard bridges them.

5. **First deploy** — the release chain never dispatches a prerelease, so
   bring-up dispatches the production workflow
   (`.github/workflows/deploy-prod.yml`) on the tag itself:

   ```bash
   gh workflow run deploy-prod.yml --ref <tag>   # a tag cut after this change shipped
   ```

   The dispatch only queues the run: it **pauses for the owner's approval** on
   the `production` environment before the `deploy` job runs or any `production` secret
   is injected, so bring-up needs the owner to approve it in the run's UI
   (§ Production approval gate and the tag gate). Every later re-dispatch
   pauses the same way.

   **Once approved, the run mutates in this order: assert the required
   `production` secrets (pure preflight, no mutation) → resolve the deploy tag
   and validate it against the checked-out version surfaces (pre-mutation,
   § Production environment) → apply the prod D1 migrations → replay the
   idempotent App-attribution repair → zero-orphan and encryption-key gates →
   create the private review-input bucket → **Deploy Worker (prod)**
   (`wrangler deploy --env production --config ./wrangler.deploy.jsonc
   --var "DEPLOYMENT_MODE:saas" --var "PLATFORM_OPERATORS:…"
   --var "REVIEW_INPUT_ACCOUNT_ID:…" --var "BILLING_LIVEMODE:true"`) → write the
   `production` secrets (`wrangler secret bulk`, then the optional
   `ALERT_WEBHOOK_URL` bind/null-delete) → **Deploy serving version (prod)** —
   the LAST version-creating command, so the serving version carries the
   deployment shape (a `secret bulk` republishes the config value) → re-read the
   live Worker version → smoke.** Deploying *before* the
   secrets is deliberate: the
   earlier order wrote them first, and on a first bring-up that made wrangler
   materialise a **bound-less draft Worker** (`mstar-inspector-production`
   without its bindings) holding the production secrets until the deploy step
   landed in the same run. Deploying first creates the Worker with its real
   bindings and no secrets; neither the deploy nor the migrations read the
   Worker secrets (they authenticate with the CI token), and the smoke stays
   last. No step of the run depends on the secrets being written earlier.
   The required-secret assertion (`:?required`) is a **pure preflight beside
   the environment-marker assertion, before the first mutating command**: a
   missing `production` secret reds the run before production is migrated or
   deployed, never after. It is only the `wrangler secret bulk` **writes** that
   stay after the deploy — the assertion is not repeated there.

   **`<tag>` must be created after this change ships.** `gh workflow run`
   runs the workflow **as defined at that ref**, and the repository's existing
   prerelease tag `v1.0.0-alpha.2` predates this change: its tree has no
   `deploy-prod.yml` and no `env.production`, so `gh workflow run
   deploy-prod.yml --ref v1.0.0-alpha.2` cannot start this workflow at all.
   The bring-up tag must therefore be a tag whose tree contains the workflow —
   cut a fresh prerelease after the merge (e.g. Release prep with
   `1.0.0-alpha.3`), or any tag created on or after the merge commit. The
   release chain will not move the old tag onto the merge commit either
   (`release:validate` fails when `v<version>` already points at a different
   commit), so `v1.0.0-alpha.2` cannot be reused.

   A manual dispatch is explicit human intent and **may** deploy a prerelease
   tag; the run deploys exactly the commit it was dispatched on — the tag's
   commit, pinned as the run's SHA — and a dispatch on a branch
   is refused before any mutation (§ The run's ref is the deployed checkout).
   Its own smoke asserts `https://inspector.mstar.page/healthz` returns
   `{"ok":true,"version":"v<tag>"}`.

   **If the first run reds at that smoke, the deploy itself still
   succeeded.** This first run also publishes the 12 `inspector.mstar.page`
   Workers Routes declared in `env.production.routes`, and DNS/route
   propagation can outlast the smoke's ~3.5-minute budget (5 attempts ×
   `curl --max-time 30` + 10s sleeps), so healthz can still be unreachable
   when the loop gives up.
   Recovery is to re-dispatch the same tag
   (`gh workflow run deploy-prod.yml --ref <tag>`): the migrations are a
   no-op against the already-migrated database and the secrets are re-injected
   idempotently, and the smoke then sees the provisioned domain.

### `env.production.vars` is the plain-var roster for production

`wrangler.jsonc` declares four plain vars per environment — `DEPLOYMENT_MODE`
(`self-hosted` top level, `saas` in `env.production`, § Deployment mode),
`BILLING_LIVEMODE` (`false` top level, `true` in `env.production`),
`REVIEW_INPUT_ACCOUNT_ID` (empty in the template; both workflows pass the
account id with `--var`) and `REVIEW_INPUT_BUCKET_NAME`
(`mstar-inspector-review-input` top level,
`mstar-inspector-production-review-input` in `env.production`). Both deploy
workflows re-supply `DEPLOYMENT_MODE:saas`, `BILLING_LIVEMODE` (`false`
staging, `true` production), `REVIEW_INPUT_ACCOUNT_ID` and `PLATFORM_OPERATORS`
with `--var` on every deploy-capable step, so the `--var` values win; changing
one means editing `wrangler.jsonc` **and** the `--var` in both workflows, then
redeploying. `PLATFORM_OPERATORS` (the fifth Worker var) is not declared in
`wrangler.jsonc`: it is bound from the GitHub repository variable on every
deploy (§ Platform operators), so a hand-set value is replaced by that
command. No dashboard-set plain var survives either: wrangler accepts
`keep_vars` only at the top level and **rejects it inside an environment
block** (`Unexpected fields found in env.production field: "keep_vars"`), so
an automated `wrangler deploy --env production` wipes dashboard-set plain
vars. This repo declares no top-level `keep_vars` either, so a dashboard-set
plain var is not durable on staging. The Deploy-time layer section of
`docs/runtime-configuration.md` is the full inventory.

**No review control is a plain var, and nothing here changes review
behaviour.** Every review setting is a D1 row read per decision point, so the
var wipe costs nothing. Trigger mode, depth, the Check gate, draft review, and
the business pause live on `review_targets`; a target inherits each workspace
default independently through its 6-bit `review_config_override_mask` (a set
bit answers from the target row, a clear bit from the workspace defaults —
`workspaces.default_review_trigger_mode`, `workspaces.default_review_level`,
`workspaces.check_min_score` / `workspaces.default_check_pass_verdicts`,
`workspaces.default_review_drafts`, `workspaces.default_review_enabled`). A
null effective level falls through to `review.level.default`. The runtime
image is `review_bots.sandbox_image_id`. `github_apps.review_enabled` remains
an operational pause the webhook and the consumer still honor; the dashboard
pause writes the target, or `workspaces.default_review_enabled` when mask bit
32 (`review_enabled`) is clear. `0067` dropped the owner allowlist. The
`review_global` server flag and the platform scheduling keys (system cap,
workspace default, multi-push strategy and rapid-push debounce) are D1 rows.
`docs/runtime-configuration.md` is the inventory. There is no
deployment-wide review depth and no deployment-level brake *var* — do not
introduce one (`.env.example`).

Sign-in itself needs no plain var: it is open to any GitHub login (§ 6).

### Maintenance: `env.production` duplicates the resource keys

Wrangler named environments do not inherit resource keys, so `env.production`
repeats every one of them (KV, D1, queues, containers, Durable Objects +
migrations, cron triggers, assets, observability) with the production values.
**Every new binding, migration tag, cron or asset change made for staging must
be repeated inside `env.production` in the same change**, or production
deploys without it — `tests/contracts/wrangler-env-parity.test.ts` fails when a
restatable top-level key is not restated. That lock also pins the
`env.production` Worker **name** (`mstar-inspector-production`, distinct from
staging's), the binding **names**, crons and migration tags + class lists (set
equality with the top level), the container `class_name` and image keys, and the
prod-only D1 database / queue / route host values it points at, and rejects any
resource identity the two blocks share. The container image `dockerfile` /
`build_context` **values** stay guarded by `tests/contracts/sandbox-images.test.ts`.
What no test can see is value drift **inside** a restated key the lock compares
only by identity: a prod KV namespace id or D1 `database_id` swapped for another
value that is still distinct from staging passes both the set-equality and the
shared-identity checks, so that residue remains review discipline.

### Rollback (production)

Same manual-only policy as staging (§ Rollback): the production workflow never
rolls back. A failed run stops red; the operator investigates and, if needed,
restores by hand.

- **Code/config** — `wrangler versions deploy --env production
  --config wrangler.local.jsonc <version-id>@100%` **is version-only**: it re-points production at an
  already-uploaded version and changes no secret, var or migration. It
  re-points the **Worker version only** — the sandbox **container image**
  keeps whatever the last `wrangler deploy` pushed, so a version-only rollback
  across a container-affecting release pairs the old Worker with the newer
  image. Use the re-dispatch door below (it ships the older tag's container
  image too) when the rollback spans such a release. Version ids
  come from `wrangler deployments list --env production --config wrangler.local.jsonc` or the run's summary /
  `deploy-evidence` artifact.
- **Re-dispatching `deploy-prod.yml` on an older tag is NOT version-only** —
  `gh workflow run deploy-prod.yml --ref <older-tag>` deploys exactly the
  commit that tag pointed at when the run was created
  (§ The run's ref is the deployed checkout) and re-runs the whole job (after
  pausing for the owner's approval — § Production approval gate and the tag
  gate): it
  applies the D1 migrations (`--remote --env production`, forward-only),
  deploys the older tag's code, container image and
  `wrangler.jsonc` `env.production` **vars** — which overwrite every plain var
  set in the dashboard (§ `env.production.vars` is the plain-var roster) — and
  then
  re-injects the **current `production` environment secrets** (all four
  required ones, plus `ALERT_WEBHOOK_URL` written when the secret is set and
  **deleted** when it is not). Before dispatching, review the `production`
  environment's secrets
  and `env.production.vars` **at that tag**; rotate anything the older values
  would silently restore.
- **Pre-R2 versions are not a lossless rollback target** once an R2-only attempt exists
  ([§ R2 review-input bucket](#r2-review-input-bucket-prerequisite)): the old recovery pass can
  terminalize paid work it cannot see. Use an R2-aware version or a forward fix; a pre-R2 version
  needs a verified drain first.
- **D1 migrations are forward-only** — roll back code, never the schema; a
  rollback after migrations applied would be a schema mismatch (§ Rollback).
  The re-dispatch door above is not a data restore: it re-applies migrations
  forward, so it cannot undo writes the new code made.
- **D1 restore (production): accepted limitation.** This runbook publishes no
  verified production `time-travel` restore command, because Time Travel
  support for `mstar-inspector-prod-db` is unverified: it requires a
  GA-backend database, and the backend cannot be read from a checkout
  (`wrangler d1 info` no longer prints a usable `version` — § D1 migrations;
  a checkout-scoped query of the production database fails with
  `Authentication error [code: 10000]`). Treat the backend as UNKNOWN, never
  as GA. The restore itself follows Cloudflare's official procedure,
  `developers.cloudflare.com/d1/reference/time-travel/` — GA restore path,
  destructive in place, bookmark lookups limited to the last 30 days.
  **Before a risky deploy the operator must capture the current bookmark and
  keep it with the deploy record**:
  `wrangler d1 time-travel info mstar-inspector-prod-db --env production --config wrangler.local.jsonc`
  (or `--timestamp=<RFC3339>` from before the apply, for that point's
  bookmark). Two outcomes are distinct: a confirmed `alpha` backend means
  Time Travel does not exist for that database — skip the bookmark path and
  use Cloudflare's export/restore guidance instead. Any UNKNOWN outcome
  (authentication, network, or unparseable failure) establishes nothing
  about support: it only means the backend cannot be determined from this
  environment, so **stop the restore decision** until access or backend
  verification is available — do not assert Time Travel is unavailable and
  do not choose an alternative recovery path on that basis.
- **Secrets/vars** — untouched by a version-only rollback; a re-dispatched older
  tag rewrites them from the `production` environment and that tag's config
  (previous bullet). Rotate explicitly when the rollback is
  security-motivated.

## Platform operators (`PLATFORM_OPERATORS`)

Deploying the product does not grant sight of any tenant. `PLATFORM_OPERATORS`
is a comma-separated, case-insensitive list of GitHub logins (a **Worker var**,
never a secret — logins are public identity) and holds **no business rights**:

| Caller | What they get |
|---|---|
| workspace member that is also listed | ordinary membership rights — the ceiling never applies |
| listed, not a member, no live `support_grants` row | the outsider 404 on every workspace path |
| listed, not a member, live grant | `read`-declared routes only: the workspace view, the member list (login + role); every other path is 403 |

Expiry is read from `support_grants.expires_at` on every request — there is no
scheduled job and no status column, so an expired grant answers exactly like no
grant. Every operator decision the workspace gate makes appends one
`audit_events` row **before dispatch** (`support.read` / `support.forbidden` /
`support.denied`), so a route added later cannot skip the record. HTML shell
loads (`/dashboard`, `/dashboard/<ref>/repos`) are served by `spa-dispatch`
rather than the workspace gate, so they are classified by the same function but
append no row.

A membership-less operator's landing is `/dashboard/<ref>/repos`: the shell
redirects the bare `/dashboard` there whenever the gate would classify that
login `operator-granted`, because the support view derives its API base from
the pathname's workspace segment.

`PLATFORM_OPERATORS` is not declared in `wrangler.jsonc` because it is not
config: it is a **Worker var bound from the GitHub repository variable**
`vars.PLATFORM_OPERATORS` (Settings → Secrets and variables → Actions →
**Variables**), which is the single source of truth. Both the Deploy and the
Prod release workflow already pass it unconditionally as
`wrangler deploy --config ./wrangler.deploy.jsonc --var "PLATFORM_OPERATORS:${PLATFORM_OPERATORS:-}"` on every
deploy-capable step, so the value configured in GitHub is what the Worker
carries after any deploy — a plain var hand-set on the Worker (dashboard or a
one-off `wrangler deploy --var`) is overwritten by that command on every deploy
and is therefore never the way to configure this. Production offers no second
route either: `env.production` **rejects `keep_vars` inside an environment
block**, so the next `wrangler deploy --env production` also wipes a value set
on the production Worker from the dashboard (§ `env.production.vars` is the
plain-var roster). An empty/unset value means "no operators", which is the
default and is safe: nobody gains access.

### Opening a support window

The console is the normal path. Sign in as a platform operator on a `saas`
deployment and open `/_internal_admin/support-grants`: the form posts
`{ workspaceId, operatorLogin, reason, ttlHours }` to
`POST /_internal_admin/api/support-grants`, and each row's **Revoke** sends
`DELETE /_internal_admin/api/support-grants/<id>`. Grant creation is therefore
an audited HTTP write, not a store-only action: both requests append exactly one
`audit_events` row carrying the grant's target `workspace_id`
(`support.grant.create` / `support.grant.delete`). The console does not exist on
`self-hosted` (it registers no route there), so on that deployment the
break-glass SQL below remains the only path.

While the row is live the workspace members see an undismissable notice (who,
why, until when) and the operator sees only the read-only support face. There is
no tenant-facing control at all. Ending the window early is the console's
**Revoke**, which deletes the grant row(s) for that (workspace, operator) pair
and appends one `support.grant.delete` audit row: a grant is time-boxed access,
not history.

Access is decided per request by **the newest append for that (workspace,
operator) — the highest `rowid`** (`hasValidGrant`), which tests only that one
row's `expires_at > now`. The members' notice read
(`listActiveSupportGrants`) applies the same one-row-per-operator rule, so both
reads agree, and a lapsed row stops matching exactly like no row at all.
Revoking removes the whole pair, so an older append can never be revealed by a
later delete.

#### Break-glass: hand-written SQL

Reach for this only when the console is unavailable — `self-hosted` (no console
at all), an outage, or a row that must physically go (e.g. it holds a secret in
`reason`). It is **outside the audited path**: no `audit_events` row is written,
so record the action in the workspace's incident log yourself.
`migrations/0029_operator_support.sql` owns the DDL.

```sql
-- `id` is any UUID; `granted_by` is the creating operator's login (not a FK).
INSERT INTO support_grants
  (id, workspace_id, operator_login, reason, granted_by, created_at, expires_at)
VALUES
  ('<uuid>', '<workspace_id>', '<operator login>', '<why support is needed>',
   '<your login>', '<ISO now>', '<ISO now + window>');
```

```sh
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc \
  --command "INSERT INTO support_grants (id, workspace_id, operator_login, reason, granted_by, created_at, expires_at) VALUES ('$(uuidgen)','<workspace_id>','<operator>','<reason>','<you>','$(date -u +%FT%TZ)','<ISO expiry>')"
```

Closing a window by hand is a delete of the same pair the console's Revoke
removes:

```sh
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc \
  --command "DELETE FROM support_grants WHERE workspace_id = '<workspace_id>' AND operator_login = '<operator>'"
```

A hand-written delete leaves no record that a window ever existed. Do not
"revoke" by appending a row with a `now` stamp instead: the console's path is
the delete above, and keeping two revocation idioms makes the ledger read
differently depending on who acted.

`audit_events` is append-only: no code path updates or deletes a row, and the
migration declares no cascade. `owner`/`admin` read them through
`GET /dashboard/<ref>/api/audit?limit=`, which a plain `member` and a granted
operator both get 403 from.

## Repairing a replayed 0027 membership backfill

Before the split, both workflows replayed `0027` (which then also inserted a
`workspace_members` row per `users` row) on every deploy, so a live deployment
may hold memberships nobody granted. Those rows are identifiable by their
`created_at`, but the stamp alone is **not** enough to identify them: the old
`0027` wrote the fixed stamp `2026-10-21T00:00:00.000Z` for EVERY row it
backfilled, including the legitimate pre-cutover members it was supposed to
create. What distinguishes a wrong row is the stamp **plus** who it points at.

The populations, after `migrations/0030_workspace_membership_cutover.sql` has
applied through the ledger:

| `workspace_members.created_at` | `users.created_at` | Origin |
|---|---|---|
| `2026-10-21T00:00:00.000Z` | before the cutover | legitimate: `0027`'s original backfill |
| `2026-10-21T00:00:00.000Z` | at/after the cutover | **wrong**: a `0027` replay added a login that signed up after open sign-in |
| `2026-10-22T11:13:45.000Z` | before the cutover | legitimate: `0030` applied by the ledger |
| the real clock | either | legitimate: invite accept or workspace creation |

That is the whole discriminator: a login that signed up **after** open sign-in
could only have got a `default` membership from the replay, so the join on
`users.created_at` selects exactly those rows and nothing else.

1. **List what the replay wrongly added.** A login that signed up at or after
   the cutover (`2026-10-22T11:13:45.000Z`) was never a member of `default` —
   open sign-in joins nobody — so a membership it holds under the legacy stamp
   came from a replay. This is the same predicate step 2 deletes on, so the
   list is exactly the damage:

   ```sh
   wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc \
     --command "SELECT u.github_login, wm.role, wm.created_at, u.created_at AS signed_up_at FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = 'default' AND wm.created_at = '2026-10-21T00:00:00.000Z' AND u.created_at >= '2026-10-22T11:13:45.000Z'"
   ```

   Check the list against the member list the owners expect. A login that
   signed up after the cutover but was properly invited has the **clock** as
   its stamp, so it does not appear here and is never deleted. A name that
   should be a pre-cutover member but appears here means the deployment's
   cutover instant differs from the one `0030` assumes (see that migration's
   header) — stop and reconcile before deleting.

2. **Delete those rows.** The `user_id IN (…)` half is not optional: dropping
   it would delete the legitimate pre-cutover members `0027` wrote, because
   they carry the same fixed stamp. The `users` rows themselves stay.

   ```sh
   wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc \
     --command "DELETE FROM workspace_members WHERE workspace_id = 'default' AND created_at = '2026-10-21T00:00:00.000Z' AND user_id IN (SELECT id FROM users WHERE created_at >= '2026-10-22T11:13:45.000Z')"
   ```

   The `created_at` half keeps the delete off real joins (invite accept and
   workspace creation stamp the clock) and off `0030`'s own output (stamped at
   the cutover); the `user_id` half keeps it off the legitimate pre-cutover
   backfill. Both are needed.

3. **Nothing to restore.** Pre-cutover members are never touched by step 2, so
   there is no repair to apply — do not re-run `0030` for this. Its `NOT EXISTS`
   guards only skip members whose row still exists; it cannot tell "never was a
   member" from "an owner removed them from the members page", and a workspace
   removal writes no `removed_logins` record. A hand re-run would therefore
   re-add people an owner deliberately removed.

   Re-admission is the invite: an owner invites the login and it accepts. That
   is the only supported path back into a workspace, and it is the same path
   the members page offers.

Ordering note: run (1), then (2). There is no third step to order against. If
the deployment has **not** yet applied `0030`, apply it first (`wrangler d1
migrations apply mstar-inspector-prod-db --remote --env production --config
wrangler.local.jsonc`): until it
has, the legitimate pre-cutover rows it would write are missing, and step (2)
is still correct on its own predicate.

### The FIRST application has the same blind spot

**Scope: this subsection targets a staging copy or a self-hosted deployment
tracking the branch — not the production upgrade path, so its commands use the
staging binding (`mstar-inspector-db`).**

The hand re-run above is not the only way `0030` can restore somebody. Its
`NOT EXISTS` guard looks at live memberships only, so the **first** ledger
application — the normal, once-per-database one — re-grants `default` to any
pre-cutover user whose membership no longer exists and who has no
`removed_logins` row.

That is unreachable on the production upgrade path: there every removal went
through the operator `removeUser` path, which writes the `removed_logins`
tombstone in the same batch, so the guard excludes it. The reachable case is a
database that already ran this branch's code **before `0030` existed** — a
staging copy, or a self-hosted deployment tracking the branch. On that
database the members page's own removal (`/members/remove` →
`deleteWorkspaceMember`) deletes the membership row and writes no tombstone, so
a pre-cutover user removed there is indistinguishable from a user who was
never a member, and the first apply re-adds them to `default` with no invite.

An operator of such a database should, **before** applying `0030`:

```sh
wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc \
  --command "SELECT u.id, u.github_login, u.created_at FROM users u WHERE u.created_at < '2026-10-22T11:13:45.000Z' AND u.role IN ('admin', 'member') AND NOT EXISTS (SELECT 1 FROM workspace_members wm WHERE wm.workspace_id = 'default' AND wm.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM removed_logins r WHERE r.github_login = u.github_login COLLATE NOCASE)"
```

That is `0030`'s own `SELECT`: the same cutover stamp, the same `role` filter
and the same two `NOT EXISTS` guards, so it returns exactly the rows
the migration would consider inserting. They fall into two groups, and **only
the second one needs action**:

- **Backfill targets — nothing to do.** A pre-cutover login that never reached
  `default`: an interrupted earlier backfill, or a database where the
  membership half never ran. `0030` inserts it, which is the intended outcome.
- **Members-page removals — tombstone first.** A login an owner removed from
  the members page on this database. That removal deleted the membership row
  and wrote no `removed_logins` record, so it is indistinguishable from the
  group above and the migration would re-add it.

Nothing in the database separates the two groups — that absence *is* the blind
spot. Decide from your own history instead: ask the owners which logins they
removed from the members page on this database. The members page is the only
path that drops a membership without writing a tombstone, so a pre-cutover
login they remember removing is the row to tombstone. Do it for **only** those
logins:

```sh
wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc \
  --command "INSERT INTO removed_logins (github_login, removed_at) VALUES ('<login>', '<ISO-8601 UTC>')"
```

Know the blast radius before you write one: `removed_logins` has **no
workspace column** and matches `github_login` case-insensitively, so a row
blocks **every** workspace's invite of that login on this deployment, not just
`default`'s, and it blocks the login's next sign-in if its `users` row is
already gone. An existing `users` row and existing memberships keep working,
but no owner can undo the record in-product — the invite form refuses with
`invite.login_removed` and points at a deployment operator, and the only code
path that clears a tombstone (`createUser`) has no production caller. For a
login whose row was already deleted, that removal is effectively permanent.

Then apply. Nothing needs removing afterwards: anything the migration restores
was a login you deliberately left un-tombstoned in the step above.

This is a one-time effect, not a standing hole: the ledger applies `0030` once
per database. A database that has already applied it is unaffected, and a
future deploy never re-derives membership — that is the whole point of the
split from `0027`.

## Tenant read path (single)

Tenant isolation has no switch: there is one read face, and it always resolves
the workspace. Three invariants carry that guarantee:

1. **One SQL face.** Every execution-facing App read (`APP_READ_SQL` in
   [`src/dashboard/apps-store.ts`](../src/dashboard/apps-store.ts)) INNER JOINs
   `app_workspaces`, so an App with no workspace mapping is invisible to the
   pipeline instead of silently global.
2. **The zero-orphan gate.** Both deploy workflows assert zero unmapped Apps
   before any deploy-capable step, and again against the version serving traffic
   (§ Gate ordering) — a gap can neither reach nor survive a deploy.
3. **One workspace route family.** Every dashboard page under
   `/dashboard/<workspaceRef>/…` is scoped to that workspace; `/dashboard` and
   `/dashboard/apps` are root redirects, and `/dashboard/apps/<appId>` still
   serves the legacy App detail page.

| Path | Answers |
|---|---|
| `/dashboard/<ref>/repos` | that workspace's repositories (the dashboard default) |
| `/dashboard/<ref>/repos/<targetId>` | one repository's review settings, insights and pull requests |
| `/dashboard/<ref>/prs`, `/insights` | the workspace's pull requests and insights pages |
| `/dashboard/<ref>/apps` | that workspace's Apps |
| `/dashboard/<ref>/apps/<appId>?tab=settings` | that App's GitHub identity settings (credentials, webhook, visibility, client secret) |
| `/dashboard/<ref>/apps/<appId>?tab=installations`, `?tab=delivery` | that App's installations and deliveries |
| `/dashboard/<ref>/bots`, `/dashboard/<ref>/bots/<botId>` | the workspace's Bot directory and one Bot's configuration (model chain, per-role overrides, provider keys, review settings) |
| `/dashboard/<ref>/members` | that workspace's members |
| `/dashboard/<ref>/settings` | that workspace's settings (owner-only) |
| `/dashboard/<ref>/api/…` | that workspace's API (`/api/apps`, `/api/review-bots/<botId>/…`, `/api/targets/…`) |
| `/dashboard/apps/<appId>/settings`, `/dashboard/<ref>/apps/<appId>/settings`, `/dashboard/<ref>/apps/<appId>/bot` | 302 redirect to `/dashboard/…/apps/<appId>?tab=settings` |
| `/dashboard`, `/dashboard/apps` | 302 redirect to `/dashboard/<workspaceRef>/repos` |

The workspace route family is the **second** segment that scopes a path to a
workspace: `repos`, `apps`, `members`, `settings`, `api`, `review-bots`,
`bots`, `onboarding`, `prs`, `insights` (one array,
`WORKSPACE_FAMILY_SEGMENTS` in
[`src/spa/routes.ts`](../src/spa/routes.ts), which both the SPA matcher and the
Worker gate read). The Worker's route-family gate admits every segment except
`repos` and `settings`, which are served by the shell alone (the repository
and workspace settings pages).

The reserved first segments (`apps`, `api`, `oauth`, `members`, `login`,
`logout`, `manifest`, `locale`, `healthz`) never name a workspace. That is a
**different** list from the family above: the reserved words occupy the first
segment, which is why `apps`, `api` and `members` can be both. `settings` is a
family segment but **not** reserved — it names no first-segment route, so a
workspace may take that slug and is then reached at `/dashboard/settings/apps`
(§ App creation is workspace-scoped).

### App creation is workspace-scoped

An App belongs to exactly one workspace, so the creation flow needs a target.
The SPA's Create form posts to `/dashboard/<slug>/manifest/start`, which judges
the caller's `owner`/`admin` role **in that workspace** and carries the
workspace's stable **id** through the signed state and the encrypted hold, so
the callback and the recovery resubmit write the App into the same workspace
they started in — a mid-flow rename (or a later workspace taking the old slug)
cannot redirect the App to another tenant. The current slug is resolved from
that id only when a URL is built, after the write.

The deployment-level `POST /dashboard/manifest/start` still exists for a
single-workspace deployment (there the sole workspace is unambiguous). On a
deployment with more than one live workspace it answers `409` with
`{"code": "workspace_required", "message": …}` — or the styled error page for a
browser navigation — instead of a bare `403`: nothing about the caller's rights
is wrong, the request is simply missing its target.

`GET /dashboard` follows the same rule: one membership redirects to that
workspace's Apps page, several memberships redirect to the login's first one
(ordered by name, then id) and the switcher offers the rest.

### The v1.2 tenant mode switch is removed

The mode var that chose between the two read faces (migration `0026`) is gone
end to end: no reader, no validator, no workflow var, no dispatch input, no
`env.production.vars` entry. **Delete it wherever a deployment still carries
it** — a GitHub Actions repository variable, a `.dev.vars` line, a worker
secret — so configuration matches code. Nothing reads it, so a leftover value
is not a supported state; the upgrade step is removal, not tolerance.

The config-level rollback lever (re-deploy the same tag with the other mode) is
removed with it, so rollback is a `git revert` of the commit that deleted it
(§ Rollback). Nothing a running installation relied on is lost: the retired
face served the pre-workspace route family, which already answered 404 under
the workspace routes.

The removal is recorded in the released changelog fragment
(`.changes/archive/1.0.0-rc.1/deployment-mode.md`), which is the only place the
retired name appears literally. The deploy-guard tests under `tests/scripts/`
assert that no deploy workflow brings the retired tenant-mode variable back,
and are the reason a search may still surface those files.

## Deployment mode (`DEPLOYMENT_MODE`)

One Worker var selects the **product shape**. It decides exactly one question:
whether an instance whose `users` table is empty tells its first signer-in the
empty-instance story.

| Value | Empty `users`, first successful GitHub login | Set by |
|---|---|---|
| `self-hosted` | one screen saying this instance has no accounts yet and that this login is now an account on it, with workspace creation as the next step | local dev — set `DEPLOYMENT_MODE: "self-hosted"` in `wrangler.jsonc` `vars` |
| `saas` | no instance story: workspace creation only (or the login's workspaces once `users` is not empty) | staging (`deploy.yml`) and production (`deploy-prod.yml`), both `--var DEPLOYMENT_MODE:saas` |

Once `users` is not empty, neither shape shows the guidance. **There is no
default.** Unset, empty and every other value fail loud: `deploymentModeOf` in
[`src/worker/env.ts`](../src/worker/env.ts) throws
`DEPLOYMENT_MODE must be "self-hosted" or "saas", received <value>`, and the
request faces answer `500` with that text — never a guidance page, never a
fallback.

**The read faces.**
[`src/worker/index.ts`](../src/worker/index.ts) reads it on every request and
scheduled invocation: the top-level router mounts the admin console and
billing app only when the mode is `saas`; the webhook enqueue passes the mode
(`saas` / `self-hosted`) into bot selection (`selectReviewBot`); the scheduled
handler gates the SaaS-only lanes (catalog crossing and deferred billing
reconciliation) and passes the mode into `runSweep`.
[`src/worker/spa-dispatch.ts`](../src/worker/spa-dispatch.ts) reads it for the
boot payload, the first-instance cookie and the login/landing face, and
[`src/dashboard/index.ts`](../src/dashboard/index.ts) reads it for the
post-login landing decision, workspace plan resolution and the billing routes
(`src/dashboard/billing-routes.ts`, `billing-topup-routes.ts` answer 404
unless `saas`). [`src/admin/index.ts`](../src/admin/index.ts) reads it for the
`dashboard.public_origin` default (`PUBLIC_ORIGIN_SAAS_DEFAULT` on `saas`,
`null` otherwise). The queue consumer does not read it — a bad value must not
kill reviews.

**It rides `--var`, and the shape is deploy wiring, not a rehearsal.** Both
workflows pass `--var DEPLOYMENT_MODE:saas`; the parity lock in
`tests/contracts/wrangler-env-parity.test.ts` pins that against
`env.production.vars`, because a deploy that lost the flag would silently fall
back to the config value. The **top-level `vars`** declares
`DEPLOYMENT_MODE: "self-hosted"` instead — that block is what `wrangler dev` and
a manual **self-hosted** deploy resolve, so a local instance starts self-hosted
without any `--var`. A manual deploy to this repo's staging must pass the flag
too (`wrangler deploy --config wrangler.local.jsonc --var
"DEPLOYMENT_MODE:saas"`): without it the run takes the top-level `self-hosted`
and serves the wrong shape. The two values disagree
on purpose; the parity lock pins each to its block.

**The container image is rebuilt, not byte-identical.** Both images are built
from a rolling apt base, so a byte-identical rebuild is not provable. Pass a
previously recorded digest as `-f expected_container_digest=sha256:…` and the
run records `container_digest_match=true|false` in its summary; a mismatch is a
**warning** naming the rolling-base reason, never a silent pass. With the input
omitted, the summary says `unreported`.

Every run records `deployed_sha=<sha>` **only when every step that creates a
Worker version succeeded**; a failed or skipped deploy records
`deploy_status=not-deployed` plus the `requested_sha` instead, so the summary
never claims a deploy that did not happen. Production has two such steps — the
bindings deploy (`steps.deploy`) and the serving deploy (`steps.serving`) — so
a run whose first deploy went green but whose serving deploy failed reports
`not-deployed`. The Worker version id is captured in a separate, non-fatal step
(`version_id=unreported` on a log-shape problem), so a capture failure can never
contradict a successful deploy.

### Gate ordering (zero-orphan abort gate)

Each deploy run performs, in order:

1. `wrangler d1 migrations apply` — forward-only; applies `0026`/`0027`/`0030`
   on a fresh database. `0027` is the historical attribution backfill: it runs
   here, before `0056` renames the tables it names. `0030` is
   the one-time, cutover-scoped membership backfill and runs here exactly once.
2. **Replay** [`scripts/workspace-backfill.sql`](../scripts/workspace-backfill.sql)
   — the attribution repair in the current table names (`app_workspaces(app_id)`
   and `review_bots`): `INSERT … SELECT … WHERE NOT EXISTS`, so a re-run
   repairs a partially applied deploy and inserts nothing that exists. It writes
   **no** `workspace_members` row: replaying a per-person write is what made a
   routine deploy re-add every login (removed members included) to `default`.
   Never add one back.
3. `bun scripts/assert-tenant-attribution.ts --db <name> [--env production] --config ./wrangler.deploy.jsonc` —
   `SELECT COUNT(*) … WHERE w.bot_id IS NULL` through
   `wrangler d1 execute --remote --json`. **A non-zero count exits the run
   before every deploy-capable step** (an unmapped App vanishes from every
   execution-facing read, silently). Both questions forward `--config` to that
   internal `wrangler d1 execute`, so they read the rendered deploy config and
   never the tracked placeholder template. The same script then asks whether every
   live bot owns a live `review_targets` row, and a non-zero answer exits the
   same way: the review configuration lives on that row, so a target-less bot
   answers no delivery.
4. `bun scripts/assert-encryption-key.ts` — an encrypt/decrypt round-trip
   through `createSecretbox` (the runtime's own key parser), with no database
   read. **An unusable `DASHBOARD_ENCRYPTION_KEY` exits the run before every
   deploy-capable step**, naming the required shape and the observed byte
   length. Without it the deploy is green and every encrypted write answers
   500 (§ 1 of § Multi-App go-live).
5. Every step that publishes a Worker version — `wrangler secret bulk` (it
   creates and deploys a version on its own) and `wrangler deploy`. On staging
   the D1 work therefore sits **before** the secret writes, not after them.
6. Healthz / cron / digest smokes, then the same attribution gate again, against
   the artifact now serving.

## Prerequisites

### Cloudflare resources (one-time)

All bindings are declared in the `wrangler.jsonc` placeholder template; the
backing resources must exist before the first deploy, and their real
coordinates come from the rendered `wrangler.local.jsonc` (`STAGING_KV_ID` /
`STAGING_D1_ID`, § Wrangler config template and rendering):

- KV namespace `IDEMPOTENCY_KV` (id `<staging-kv-id>`, supplied by
  `STAGING_KV_ID`; the template carries `__STAGING_KV_ID__`).
- Queues — create the pair and the review-signal queue before deploy (the
  consumer config references the DLQ by name; the optional review-signal queue
  backs the `REVIEW_SIGNAL_QUEUE` producer, and a self-hosted deployment may
  remove that producer entry instead):
  ```bash
  wrangler queues create review-queue
  wrangler queues create review-dlq
  wrangler queues create review-signal-queue
  ```
- D1 database `mstar-inspector-db` (id `<staging-d1-id>`, supplied by
  `STAGING_D1_ID`; the template carries `__STAGING_D1_ID__`) with
  migrations applied — see below.
- Containers: no separate setup — the `SandboxV1` DO class (NEW class + namespace +
  `v2` `new_sqlite_classes` tag; a container application cannot change scheduling policy in
  place or reuse the 0.12 namespace) builds from `sandbox-image/Dockerfile` at deploy time
  (`images.sandbox.build_context: "."`, lite instance via `container.start()`,
  `scheduling_policy: "durable_object"`, container app `mstar-inspector-sandbox-v2`). The old
  `mstar-inspector-sandbox` app is orphaned by the cutover — delete it after the switch.
  - **Fresh workers (new account, DR rebuild, recreated smoke worker)**: the retained `v1` tag still
    declares `new_sqlite_classes: ["Sandbox"]`, and the pinned wrangler CLI replays every unapplied
    migration on a first deploy. The worker entry therefore keeps exporting a MINIMAL compatibility
    `Sandbox` class — empty, serves no requests, no container, no binding traffic (`SandboxV1` is the
    only live sandbox implementation) — so the legacy migration stays replayable and a fresh deploy
    succeeds.
  - **The compatibility `Sandbox` export is a PERSISTENT requirement, not a temporary shim.** The
    retained `v1` tag (`new_sqlite_classes: ["Sandbox"]`) must stay declared forever (migration history
    is never edited), and any worker created from scratch replays *every* unapplied step — so this
    module must always export `Sandbox` for that replay to validate. The current migration list is
    `v1` (`Sandbox`), `v2` (`SandboxV1`), `v3` (`PrReviewCoordinator`) and `v4` (`KeyCooldownV1`); no tag
    deletes a class. Ops still deletes the orphaned `mstar-inspector-sandbox` container application,
    and **the `Sandbox` class export stays** — it is what keeps `v1` replayable for any future fresh
    worker, and removing it re-arms the upload rejection this section exists to prevent. Removing the
    export would first require rewriting the retained `v1` history into a single consolidated migration
    chain and re-verifying BOTH an existing worker and a fresh one — explicitly out of scope for this
    change, not a casual follow-up.

### D1 migrations (forward-only)

> **Staging database** — the commands below run against the staging DB
> (`mstar-inspector-db`); a production apply uses
> `mstar-inspector-prod-db --remote --env production`.

The apply is **preceded by a pre-apply snapshot** — the restore point every
rollback across a table-rebuilding migration refers to (§ Rollback). `0024`
rebuilt the pre-split provider tables (create → copy → drop → rename) and the
store promotes each carried-over row to the `key_id` pool key on its first
touch, so pre-`0024` code cannot read that schema afterwards; `0025` rebuilt
the per-key model-evidence table with a deliberately empty copy; `0115` rebuilt
the configuration tables onto `review_bots`. The snapshot is also the only
recovery if a four-statement rebuild is interrupted mid-file. **Keep it** — it
is the rollback's restore point, and a bookmark expires 30 days after it was
taken.

**Confirm the storage backend FIRST.** Time Travel only exists on the current
(GA) backend: on a legacy `alpha` database the Time Travel commands fail
outright ("Time travel is not available for alpha D1 databases"), so the
bookmark path below cannot be followed at all — use the export fallback.

```bash
# 1a. Which backend? The Time Travel guard IS the discriminator: the pinned
#     CLI reads the database's storage version server-side and refuses an alpha
#     DB. (`wrangler d1 info … --json | jq -r .version` cannot answer this —
#     the pinned wrangler CLI deletes the `version` key before printing, so it is
#     always null.)
#       prints a bookmark line                                  → GA   → step 1b
#       fails: "Time travel is not available for alpha D1..."   → alpha → step 1b′
#       ANY other outcome (auth error, network error, unparseable
#       output) is UNKNOWN — stop and resolve it, never assume GA.
#       Take step 1b′ in the meantime: an export is a valid
#       restore point on BOTH backends.
wrangler d1 time-travel info mstar-inspector-db --config wrangler.local.jsonc

# 1b. GA backend: keep the printed bookmark string — it is the restore point.
#     (Re-running the command reprints the CURRENT bookmark.)
wrangler d1 time-travel info mstar-inspector-db --config wrangler.local.jsonc

# 1b′. alpha — or an UNKNOWN backend (fail closed): export the whole database
#      instead — this file IS the restore point, and it restores on either
#      backend by importing it into a fresh database (an alpha database cannot
#      be recovered in place).
wrangler d1 export mstar-inspector-db --remote --config wrangler.local.jsonc --output pre-0025-snapshot.sql

# 2. Then apply
wrangler d1 migrations apply mstar-inspector-db --remote --config wrangler.local.jsonc   # remote (staging DB)
wrangler d1 migrations apply mstar-inspector-db --config wrangler.local.jsonc            # local dev
```

Local dev has no Time Travel backend and no remote counterpart to export — the
snapshot covers the remote (`--remote`) database only; recreate local dev from
the migrations. On the automated path the workflow applies the migrations, so
take the snapshot **before pushing the merge** that carries a table-rebuilding
migration (§ Automated deploy).

[`migrations/`](../migrations/) is the authoritative forward-only chain (0001
through the current head — 190 files at this release); each file's header
states its purpose and its ordering constraints. Migrations are **forward-only**
(0002 precedent): never hand-edit an applied migration; add the next file. The
Deploy workflow applies migrations before deploying, so a code rollback to a
version predating a new table stays safe (that version ignores the table),
while rolling the SCHEMA back is not supported. A rollback that reverts code
past a table-rebuilding migration (`0024`, `0025`, `0115`) needs the pre-apply
snapshot as well (§ Rollback). Migration `0006`'s old comment about a global
`OMP_REVIEW_MODEL` fallback is superseded by AL-24-5 — chain-less Apps fail
closed, no global chain since v0.9.

#### Upgrade step after `0038_webhook_path_drop` (every deployed App, REQUIRED)

`0038` rebuilds `github_apps` without the local route key `webhook_path`:
the per-App webhook URL is now keyed by **two immutable ids**,
`{origin}/webhook/{workspace_id}/{app_id}` (`workspaces.id` and the App's own
`github_apps.id`). The old single-segment `/webhook/<uuid>` route is retired
with **no compatibility path** — GitHub keeps delivering to it and gets a
404 until the URL is repointed.

1. Deploy (the Deploy workflow applies `0038` before the Worker ships). The
   migration is a table rebuild (SQLite cannot drop a `UNIQUE` column): it
   runs inside the migration transaction on a small table, so expect a brief
   write lock on `github_apps` during the apply and no data loss — every row
   survives. Nothing is backfilled: the two URL segments already exist in the
   database.
2. For each live App, open its App settings tab
   (`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`, where `<appId>` is the
   numeric GitHub App ID). The tab shows the **GitHub App ID** and the exact
   **Webhook URL**; the URL's path is `/webhook/<workspace_id>/<app_id>` — copy
   that URL.
3. In the GitHub App settings → **Webhook**, replace **Webhook URL** with the
   copied `https://<worker-host>/webhook/<workspace_id>/<app_id>` and save.
   Until this is done the App receives no events (its GitHub deliveries 404).
4. Verify with the R2 checklist (§ 3) — the health column should show a fresh
   `ok`/`ignored` row within a minute of the next push.

#### Upgrade step after `0036_app_identity` (every deployed App)

`0036` renames `github_apps.slug` to `webhook_path` (superseded by `0038`,
which drops that column and re-keys the URL by workspace + app id — see the
`0038` step above) and adds a nullable cached `github_slug`,
which is the bot-mention target (`@<github_slug>`; a trailing `[bot]` is accepted but optional). It has **no
backfill** — the GitHub-side slug is only knowable from GitHub. So right
after the deploy, every App that predates this change answers to **no
mention at all** until its metadata is synced once:

1. Open each App's settings tab once
   (`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`), or press **Refresh
   from GitHub** on that card (`POST /api/apps/{githubAppId}/refresh-metadata`).
   Either one syncs the
   App: a row whose `github_slug` is still NULL counts as unsynced even inside
   the read path's 24h metadata TTL, so opening the page does fetch. A failed
   sync is retried by the read path at most once per TTL window
   (`github_metadata_attempted_at`, migration `0037`) — **Refresh from GitHub**
   is the immediate retry.
2. Apps on `manual` trigger mode review on the mention only: until step 1
   they will **not** review at all. Every other mode keeps working through
   its `pull_request` trigger in the meantime.
3. Watch for the structured `mention_unresolved` warn (it carries
   `workspace_id=` and `app_id=`) while an App is still unsynced: it means a
   comment mentioned a login, but that App's `github_slug` is NULL, so the
   delivery was ignored. The delivery row still reads `ignored` — the warn is
   the only signal. Read it from the Worker's live log with
  `wrangler tail --env production --config wrangler.local.jsonc` (grep for `mention_unresolved`), or from
   Workers Logs in the dashboard, which is persisted for this deployment
   (`observability.logs.persist` in `wrangler.jsonc`) and is limited only by
   the plan's retention window.

### Secrets and vars inventory

Worker secrets are managed as **GitHub Secrets** — the Deploy workflow
injects them into the Worker via `wrangler secret bulk` on every deploy
(no manual `wrangler secret put` on the primary path). `.dev.vars` is for
local `wrangler dev` only; never put secrets in git (full per-key notes in
`.env.example`). GitHub does not allow secret names starting with `GITHUB_`
(that prefix is reserved for GitHub's own env), so the **GitHub-side** names
drop the prefix, while the **Worker-side** names (the keys `wrangler secret
bulk` writes, and what `src/worker/env.ts` reads) stay unchanged:

| GitHub name (create per environment) | Worker secret name (bulk key — unchanged) | Kind | Required | Purpose |
|---|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | — (CI only, never injected) | secret | CI | wrangler authentication for the deploy workflows |
| `OAUTH_CLIENT_ID` | `GITHUB_OAUTH_CLIENT_ID` | **variable** (not sensitive) | dashboard | user OAuth login (distinct from the review App) |
| `OAUTH_CLIENT_SECRET` | `GITHUB_OAUTH_CLIENT_SECRET` | secret | dashboard | user OAuth login App secret |
| `DASHBOARD_SESSION_SECRET` | `DASHBOARD_SESSION_SECRET` | secret | dashboard | session-cookie HMAC key |
| `DASHBOARD_ENCRYPTION_KEY` | `DASHBOARD_ENCRYPTION_KEY` | secret | multi-App | AES-256-GCM master key for the D1-stored App credentials and the Ops control-plane key pool |
| `R2_PRESIGN_ACCESS_KEY_ID` | `R2_PRESIGN_ACCESS_KEY_ID` | secret | review-input | R2 API token access key id, Object Read Only on the review-input bucket |
| `R2_PRESIGN_SECRET_ACCESS_KEY` | `R2_PRESIGN_SECRET_ACCESS_KEY` | secret | review-input | matching R2 API token secret key |
| `ALERT_WEBHOOK_URL` | `ALERT_WEBHOOK_URL` | secret | no | ops sweep alert webhook; unset = log-only alerting (§ Ops config) |

That is **five required Worker secrets** (`GITHUB_OAUTH_CLIENT_SECRET` from
`OAUTH_CLIENT_SECRET`, `DASHBOARD_SESSION_SECRET`, `DASHBOARD_ENCRYPTION_KEY`,
`R2_PRESIGN_ACCESS_KEY_ID`, `R2_PRESIGN_SECRET_ACCESS_KEY`) plus the public
`GITHUB_OAUTH_CLIENT_ID` variable written in the same bulk payload, one
CI-only secret (`CLOUDFLARE_API_TOKEN`), and one optional secret
(`ALERT_WEBHOOK_URL`). The two `BILLING_*` secrets are operator-managed
(§ Billing gateway secrets) and never appear in GitHub. The **nine GitHub
Actions variables** are `CLOUDFLARE_ACCOUNT_ID`, `OAUTH_CLIENT_ID`,
`PLATFORM_OPERATORS`, `STAGING_KV_ID`, `STAGING_D1_ID`, `PROD_KV_ID`,
`PROD_D1_ID`, `PROD_ROUTE_HOST` and `PROD_ZONE_NAME`, plus the
`production`-only environment variable `PROD_ENV_MARKER`; the six template
variables are documented in `.env.example` and § Wrangler config template and
rendering.

The Deploy workflow maps `vars.OAUTH_CLIENT_ID` →
`env.OAUTH_CLIENT_ID` → `GITHUB_OAUTH_CLIENT_ID` in the bulk payload (same
for `OAUTH_CLIENT_SECRET` → `GITHUB_OAUTH_CLIENT_SECRET`); the values reach
the Worker under the unchanged `GITHUB_` names.

**Environment scoping** — the Deploy workflow's `deploy` job targets the
**`staging` environment** (`environment: staging` on the job), so secrets
resolved for it are the **staging environment** secrets (environment-level
secrets override repository-level ones). `OAUTH_CLIENT_ID` and
`PLATFORM_OPERATORS` are **variables** (environment-level variables override
repository-level ones). Configure the five required Worker secrets under
Settings → Environments → `staging` → **Secrets**, and the variables under
Settings → Environments → `staging` → **Variables** (`STAGING_KV_ID`,
`STAGING_D1_ID`; `CLOUDFLARE_ACCOUNT_ID`, `OAUTH_CLIENT_ID` and
`PLATFORM_OPERATORS` may be repository- or environment-level).
Repository-level secrets keep working as the fallback for any name not set at
the environment level.

`DEPLOYMENT_MODE` is a **Worker var, not a GitHub Actions variable**: both
workflows pass it as `wrangler deploy --config ./wrangler.deploy.jsonc --var
DEPLOYMENT_MODE:saas` on every deploy-capable step, and `env.production.vars`
carries the same value for a manual deploy (§ Deployment mode). There is
nothing to configure in the repository settings, and no dispatch input
decides it.

### Billing gateway secrets (operator-managed)

`BILLING_HANDOFF_URL` and `BILLING_GATEWAY_SECRET` are consumed by
`src/worker/billing-gateway.ts` and the tenant billing routes, but are **not**
GitHub Secrets and are **not** written by either deploy workflow
(`wrangler secret bulk`). The deployment's secret store owns them per
environment (product × environment), with separate write-only credentials from
any read-only monitoring token. Because the workflows never touch these names,
a deploy cannot overwrite or `null-delete` them. Set them in the deployment's
secret store for the matching environment: set `BILLING_GATEWAY_SECRET` for the
inbound catalog and event webhooks, the subscription command/handoff routes and
the tenant catalog read, and set `BILLING_HANDOFF_URL` for the subscription
command/handoff routes and the tenant catalog read
(`GET /dashboard/:workspaceRef/api/billing/catalog`).
Until the secret exists, both inbound webhooks, the subscription
command/handoff routes and the tenant catalog read fail closed with
`503 billing_gateway_unconfigured`; a missing or invalid `BILLING_HANDOFF_URL`
fails the subscription command/handoff routes and the tenant catalog read
closed with the same status.
For local `wrangler dev`, set them in `.dev.vars` (see `.env.example`).
`BILLING_HANDOFF_URL` must be an absolute `https` URL; a relative or plaintext
URL fails the subscription command/handoff routes closed. Inspector makes no
outbound billing HTTP call: the browser submits the signed handoff form to
`BILLING_HANDOFF_URL` and the deployment-private gateway delivers signed
`POST /api/billing/catalog` and `POST /api/billing/events` webhooks to Inspector.

The five required secrets (plus the public `OAUTH_CLIENT_ID` variable) are
asserted non-empty in the workflow **before the first mutating command** (a
pure preflight beside the environment-marker assertion — a missing value reds
the run before production is migrated or deployed). The assertion must stay
ahead of the mutations because
`wrangler secret bulk` treats a JSON `null` as a
secret **deletion**, so empty values must never reach it. `ALERT_WEBHOOK_URL`
is optional: when the GitHub Secret is set the workflow writes it to the
Worker; when it is absent the workflow **deletes** it from the Worker (a
previously set webhook does not linger) and the Worker falls back to log-only
alerting (§ Ops config).

**Recorded Worker version = the one live after the secret uploads.** Every
`wrangler secret bulk` call creates **and immediately deploys** a new Worker
version, so the `Current Version ID` line `wrangler deploy` prints names a
**predecessor** of the version actually serving traffic, and a `version_id.txt`
taken from that log alone would misreport the live version in the
`deploy-evidence` artifact and the Release notes. After the **last** mutating
step (the `Deploy serving version (prod)` step on production — the only
`wrangler deploy` on staging — that follows the optional `ALERT_WEBHOOK_URL`
write / delete) the workflow therefore re-reads the live deployment with
`bunx wrangler deployments list --env production --json --config ./wrangler.deploy.jsonc`, selects the **newest**
deployment by `created_on` — the CLI lists deployments **ascending**, so index 0
of the returned page is the *oldest*, not the live one — and overwrites
`version_id.txt` with that deployment's version id
(`[0].versions[0].version_id`, the shape verified against the live CLI; there is
no flat `[0].version_id` form).
When that lookup cannot confirm the version — an empty list, a missing field,
or the CLI itself failing — the file records the explicit marker
`unavailable (post-secret lookup failed)` and the step emits a `::notice::`; the
deploy-log predecessor is **never** left in place as if it were live. The
re-capture can never fail the deploy, and the healthz smoke proves the release
identity independently (`healthz.version == v<tag>`).

**CI credentials** — the workflow authenticates wrangler with one GitHub
**Secret** that is never injected into the Worker: `CLOUDFLARE_API_TOKEN`
(wrangler auth). The deploy account id `CLOUDFLARE_ACCOUNT_ID`
(`<CLOUDFLARE_ACCOUNT_ID>`) is **public** (not a credential) and is
configured as a **variable** — the workflow reads it from
`vars.CLOUDFLARE_ACCOUNT_ID` (repo variable, or an environment variable under
`staging`). The account-verification step asserts it non-empty and runs
`wrangler whoami` (the run log shows the authenticated account for manual
cross-check); a missing value fails the step red (see § Local tooling for the
stale-account trap this guards).

**Token permissions** — the `CLOUDFLARE_API_TOKEN` must be an **Account API
Token** scoped to the deploy account (`<CLOUDFLARE_ACCOUNT_ID>`)
with at least: **D1 → Edit** (migrations apply), **Workers Scripts → Edit**
(`wrangler deploy` + `secret bulk`), **Workers Containers → Edit**
(`wrangler deploy` builds and pushes the sandbox image; the digest smoke
itself only reads `deploy.log`), and **Workers R2 Storage → Edit**
(`wrangler r2 bucket create` in the pre-deploy bucket step). A token that
passes `wrangler whoami`
but lacks D1 access fails the migration step with
`The given account is not valid or is not authorized to access this service
[code: 7403]` — the account id is correct; the token's permissions are not.

**Token scoping (recorded alternative).** These scopes are account-wide and both
Workers live in the one account, so the token above — the staging one the
production run reuses today (§ One-time bring-up step 3) — is full authority
over **both** instances: it can replace the production Worker or mutate
production D1 with no tag, no production run and no approval. The owner
**accepted the shared token's residual on 2026-10-14, with no technical
mitigation currently applied** — the tag gate and the required reviewer
constrain the production deploy path only, while the staging workflow runs
repository code with the same token on every `main` push and that path can
target production **directly**; they do not compensate for the credential.
The **future remedy only** (not applied today) is a **production-only token**
(the same account-level groups, ideally in a separate Cloudflare account) set as
the `production` environment secret, with the shared token rotated once
production no longer uses it. The
deployment approval governs the workflow run, never the credential
(§ Production approval gate and the tag gate).

Provider API keys and the review model chain are **not** Worker env — they
live per Bot in D1 (`bot_provider_keys` per-key pools, custom credentials in
`bot_custom_providers` / `bot_custom_provider_keys`; the chains in
`bot_model_chains` / `bot_model_chain_seats`), configured on each Bot's
dashboard page (`/dashboard/<workspaceRef>/bots/<botId>`) and injected into
the review container from the Bot's config only (AL-24-5: the `OMP_MODEL_KEY`
/ `OMP_REVIEW_MODEL` / `bun run keys` Worker-secret surface was retired with
the global fallback — a Bot missing its chain or a chain provider's key fails
its reviews closed).

Plain vars — `wrangler.jsonc` `vars` / `env.production.vars`; redeploy to change
(`docs/runtime-configuration.md` is the full inventory):

| Name | Default | Purpose |
|---|---|---|
| `DEPLOYMENT_MODE` | `self-hosted` at top level, `saas` in `env.production` | deployment shape (`self-hosted` \| `saas`); no default — unset/invalid fails loud. Both deploy workflows pass `saas` through `--var`, which also overrides the top-level value on a manual staging deploy |
| `BILLING_LIVEMODE` | `false` at top level, `true` in `env.production` | SaaS billing live-mode switch; only the exact string `true` enables live payment settlement. Both workflows pass `--var` (`false` staging, `true` production) |
| `REVIEW_INPUT_ACCOUNT_ID` | empty in the template | Cloudflare account id for the R2 S3 endpoint and the scoped egress pass-through rule; both workflows pass `--var` from `CLOUDFLARE_ACCOUNT_ID` |
| `REVIEW_INPUT_BUCKET_NAME` | `mstar-inspector-review-input` at top level, `mstar-inspector-production-review-input` in `env.production` | Bucket name for the R2 S3 endpoint and the prefix-scoped pass-through rule |
| `PLATFORM_OPERATORS` (not declared in `wrangler.jsonc`) | unset = no operators | console allowlist; bound on every deploy from the GitHub repository variable `vars.PLATFORM_OPERATORS` via `--var` (§ Platform operators) |

Review control is never a plain var. The business pause is the target's
effective `review_enabled` (the target row when mask bit 32 is set, or
`workspaces.default_review_enabled` when it is clear). `github_apps.review_enabled` is still
read and still pauses that App when it is `0`; `0057` reset it to `1` and no
dashboard route writes it. The `review_global` server flag gates the enqueue
face for every App (absent row = enabled). All of these are D1 rows, so none
is subject to `keep_vars`. On a `saas`
deployment the console's flags page (`/_internal_admin`) sets `review_global`;
a `self-hosted` deployment mounts no admin console (`/_internal_admin` is a
404 there), so the operator writes that row directly — the same statement the
console issues, run through `wrangler d1 execute` against the target database:

```sql
INSERT INTO server_flags (key, enabled, updated_at, updated_by)
VALUES ('review_global', 0, datetime('now'), '<your login>')
ON CONFLICT (key) DO UPDATE SET
  enabled = excluded.enabled,
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by;
```

`github_apps.review_enabled = 1` means the App itself is not operationally
paused. A delivery still enqueues only when `review_global` is on and the
target's effective pause is on: `review_targets.review_enabled` when mask bit
32 (`review_enabled`) is set, and `workspaces.default_review_enabled` when it
is clear. Any of those switches off still answers 2xx with zero enqueue, and
none of them deletes work already queued. The dashboard Pause control writes
the target, or `workspaces.default_review_enabled` when mask bit 32 is clear.
No dashboard route writes `github_apps.review_enabled`.

**Before deploying, list the App pause beside each live target's effective pause.**
`review_global` only stops new enqueues:

```bash
# staging (default environment)
wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --command \
  "SELECT a.id, a.github_app_id, a.status, a.review_enabled AS app_review_enabled, t.repo_owner, t.repo_name, t.review_config_override_mask, t.review_enabled AS target_review_enabled, w.default_review_enabled FROM github_apps a LEFT JOIN review_targets t ON t.app_id = a.id AND t.deleted_at IS NULL LEFT JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL WHERE a.deleted_at IS NULL;"

# production
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
  "SELECT a.id, a.github_app_id, a.status, a.review_enabled AS app_review_enabled, t.repo_owner, t.repo_name, t.review_config_override_mask, t.review_enabled AS target_review_enabled, w.default_review_enabled FROM github_apps a LEFT JOIN review_targets t ON t.app_id = a.id AND t.deleted_at IS NULL LEFT JOIN workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL WHERE a.deleted_at IS NULL;"
```

`app_review_enabled = 1` does not by itself mean that App will review. A target
reviews on the next webhook when the App row is `1`, `review_global` is on,
and the effective pause is on (`workspaces.default_review_enabled` when mask
bit 32 is clear, otherwise `target_review_enabled`). Pause that repository on
its **Review settings** tab, or the workspace default on **All repositories**,
before deploying when that repository must stay quiet.
A paused delivery still answers 2xx with zero enqueue, and its
`webhook_deliveries` row records `paused` rather than `ok`.

#### GitHub App permissions (fresh-App contract)

The App is created by the dashboard manifest flow (`src/dashboard/manifest.ts`
`buildManifest`); the requested permission set is the locked contract in
[`docs/specs/feature/review-lifecycle.md`](./specs/feature/review-lifecycle.md) §7.6
and mirrored in `.env.example`:

| Permission | Access | Why |
|---|---|---|
| Contents | **write** | Worker-only, one purpose: resolving positively verified, Inspector-owned review threads. No code-write / push / merge authority. |
| Metadata | read | required by GitHub |
| Pull requests | **write** | the review and its line comments |
| Issues | **write** | the single overall-comment upsert |
| Checks | **write** | advisory review Check Runs — the App's review-gate signal (`mstar-inspector review` on the reviewed commit). Never an approval or a merge gate. |

**What the Check means.** A review's Check terminalizes to `success` or
`failure`; `neutral` survives only in historical rows and is never produced. A
`success` conclusion records that the review **was published and met the target's
effective review gate** — the applied review's verdict is one of the effective
passing verdicts and its tally score is at least the effective floor. That gate
is the target's effective `check_min_score` and `check_pass_verdicts`
([Check gate, and the retired owner allowlist](#check-gate-and-the-retired-owner-allowlist)).
A target whose mask bit 4 (`check_min_score`) is clear uses
`workspaces.check_min_score` (NULL reads as 80); a target whose bit is set uses
its own column (floor default 80). The passing verdicts follow mask bit 8
(`check_pass_verdicts`) the same way: a clear bit uses the workspace passing
verdicts (`workspaces.default_check_pass_verdicts`, default `["ship it"]`), a
set bit the target's own column. Set it on the repository's **Review settings**
tab, or on **All repositories** for the workspace default. A change applies to
the next Check with no deploy. A
confirmed degraded publication, an unconfirmed publication, an execution
failure, or a published review that misses the gate is `failure`. It is not an
approval, not a merge gate, and never a `REQUEST_CHANGES` equivalent; the app
requests neither event. Conclusions are decided from persisted publication
proof and the applied review, not from the code path, and a Check failure never
blocks or delays the review. The summary names the verdict, score, floor and
allowed verdicts whenever the gate was the deciding factor. The Check Run
carries `details_url` =
`${public_origin}/dashboard/${encodeURIComponent(workspaceRef)}/repos/${encodeURIComponent(targetId)}?tab=pull-requests&pr=${owner}/${repo}/${prNumber}`
(no `&rerun=1`, no token, secret or execution state) only when
`dashboard.public_origin` is configured, an active `review_targets` row exists
for the App and repo (case-insensitive owner/repo, `deleted_at IS NULL`), and
either the workspace does not enable `suppress_public_repo_badge` or the PR
ledger row proves `repo_private = 1` (fail-closed: missing, `NULL` or `0`
`repo_private` omits it). Otherwise the `details_url` property is omitted
entirely. The resolver is D1-only with zero GitHub API calls and fails open on
lookup faults.

**Branch protection is user-controlled.** The app never configures, requires or
recommends a required status check. Whether any Check gates a merge is entirely
the repository owner's choice.

**Two same-name runs are possible (RL-12).** Local attempt fencing is not
external exactly-once, and `external_id` is correlation rather than a
server-side idempotency key. An attempt whose create was **unconfirmed** — the
response was lost, or a refusal landed after the request was dispatched — is
settled read-only by recovery: it adopts and terminalizes, and never creates a
second run. But a **later attempt for the same commit** is a fresh generation
with its own `external_id`, so it creates its own run instead of adopting the
earlier one. GitHub then shows **two runs of `mstar-inspector review`** for one
commit, and the **newest applicable attempt** is authoritative (it carries the
latest persisted proof). This is not a duplicate review and never authorizes
publishing twice.

Two credential boundaries back this set: the Worker mints a purpose-scoped
`review-write` grant that never leaves the Worker, while every Sandbox and
smoke token is the explicitly **repository-scoped, read-only** `sandbox-read`
grant (`contents: read`, `metadata: read`, `pull_requests: read` — the last
one because the diff step runs `gh pr diff` with exactly that token); the
Worker asserts the returned capabilities (`assertSandboxGrant`) and fails
closed on anything broader or unscoped. The manifest subscribes `pull_request`,
`issue_comment`, `check_run` and `pull_request_review_comment` (an App holding
`checks: write` is also auto-subscribed to `check_run`; a
`pull_request_review_comment` reply carrying an inline feedback instruction
feeds finding feedback and never enqueues a review by itself): `installation`
is not a subscribable GitHub App event
(GitHub's "Subscribe to events" list offers only "Installation target"), it is
delivered to every App automatically. So a new App receives
`installation.created` without any subscription, and the install-bookkeeping
path records two kinds of login on `app_installations.account_login`:

- **Authoritative** — `installation.account.login` from an
  `installation.created` / `new_permissions_accepted` event. This is the
  installation's own statement of its account, so it overwrites whatever the row
  holds (a NULL login on such an event still preserves the stored value).
- **Inferred** — the login a review delivery (`pull_request` / `issue_comment`)
  carries: `installation.account.login` when the payload has it, else
  `repository.owner.login` (a `pull_request_review_comment` inline-feedback
  delivery never records a login). An inference only **fills an empty** login;
  it never replaces one, so historical NULL rows still fill in from ordinary
  review traffic without an inference ever overwriting an authoritative value.

Both writes happen before the pause and global-flag gates, so they still land
while the App is paused or the global review flag is off (those gates close only
the review enqueue, not the bookkeeping). The `installation` branch reaches the
write on every whitelisted install action and returns without enqueuing; a
`job` delivery reaches it after the `ignore` return, so **ignored deliveries do
not reach the write** — a non-whitelisted action, a `manual`-mode App's
`pull_request`, a PR the workspace bot-PR policy ignores (§ Review triggers
(per target)), or a comment that mentions no bot never records a login. A row
accordingly stays `unknown` until the first job delivery or install event for
that App.

> **Evidence caliber:** the permission set, the purpose-scoped mint/assert and
> the recovery lanes are covered by the implementation's scoped behavioral
> tests and static checks. Live GitHub / GitHub App behavior is **not**
> verified — no live scoped run was authorized for this delivery
> (§7.13). The historical v0.2 iteration runbook (single global App,
> `wrangler secret put APP_ID`) is superseded by the dashboard manifest flow
> above and is no longer a permission reference.

### Local tooling

- Bun ≥ 1.4.0 (`package.json` engines; both deploy workflows pin 1.4.5) + `bun install`.
- wrangler 4.176.2 (pinned devDependency — `bunx wrangler` resolves it; a
  bare `wrangler` works when the global install matches).
- Authenticated to the target Cloudflare account (`wrangler login`, or
  `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` in CI).
  Account-id trap (hit live 2026-08-31): a stale `CLOUDFLARE_ACCOUNT_ID`
  exported in the shell (from another account/project) makes wrangler target
  the WRONG account → `Authentication error [code 10000]` on every API call
  (even `deployments list`). The correct account for this repo is
  `<CLOUDFLARE_ACCOUNT_ID>`. `wrangler whoami`
  prints the OAuth account but does NOT override the env var — unset it:

  ```bash
  unset CLOUDFLARE_ACCOUNT_ID   # or export the id above
  ```

  In CI the Deploy workflow guards the same trap: the account-verification
  step asserts the `CLOUDFLARE_ACCOUNT_ID` variable (see § Secrets and vars
  inventory) is non-empty and runs `wrangler whoami` — the run log shows the
  authenticated account for manual cross-check against
  `<CLOUDFLARE_ACCOUNT_ID>`.

## Domains and previews (2026-08-31 record)

Staging URL: `https://<staging-hostname>` — a Workers **Custom Domain**
(Cloudflare API/dashboard-attached, NOT declared in `wrangler.jsonc`;
`wrangler deploy` leaves such attachments untouched). The staging Worker also
serves its default
`https://mstar-inspector.<account-subdomain>.workers.dev` (account subdomain
`<account-subdomain>`). Production is different: `https://inspector.mstar.page`
is served by the **12 Workers Routes** declared in `env.production.routes`, not
by a Custom Domain (the marketing Worker owns the bare host root — see
§ Production environment).

A second custom domain `https://<staging-alias-hostname>` was briefly attached to
the same production script (a production alias, not a staging environment).
Decision 2026-08-31: REMOVED. Rationale: a genuine staging pair needs a
separate Worker with its own name and its own KV/queues/D1/container resources
— sharing this Worker's bindings or pointing another domain at the same
environments would consume production queue messages and write production D1.
That separate staging Worker now exists (`mstar-inspector`, deployed on every
`main` push — § Production environment), so pre-release verification no longer
has to share the production script.

### Pre-production verification (this Worker's real options)

> **Staging environment** — the flows below run against the default (staging)
> environment and the `<staging-hostname>` domain; the environment-free
> `wrangler versions upload --config wrangler.local.jsonc` and
> `wrangler versions deploy --config wrangler.local.jsonc <version-id>@0%`
> resolve the top-level config block. Production promotion is a separate path
> with its own resources and approval (§ Production environment,
> § Rollback (production)).

**No versioned Preview URLs.** The Worker implements the `SandboxV1` Durable
Object (container binding) — Cloudflare does NOT generate preview URLs for
Workers implementing a DO (docs: Preview URLs → Limitations; verified live:
every version row reports `has_preview:false` and versioned
`<prefix>-mstar-inspector.<account-subdomain>.workers.dev` hosts 404). The
flows that DO work:

1. **Version upload without deploy (verification via gradual rollout).**
   `wrangler versions upload --config wrangler.local.jsonc` registers a version that serves 0% traffic and
   prints NO preview URL for this Worker — verify by deploying it at 0%:
   ```bash
   wrangler versions upload --config wrangler.local.jsonc --tag "pr-<N>" --message "..."
   wrangler versions deploy --config wrangler.local.jsonc <version-id>@0%          # prod stays 100% old
   # pin a test request to the new version in the CURRENT deployment:
   curl -s https://<staging-hostname>/healthz \
     -H 'Cloudflare-Workers-Version-Overrides: mstar-inspector="<version-id>"'
   ```
   The override header only applies while the version is in the active
   deployment (the 0% slot above) — that IS the pre-prod check. Bump to 100%
   with `wrangler versions deploy --config wrangler.local.jsonc <version-id>@100%` when satisfied.
   (Version override smoke-tested semantics: docs Version overrides.)
2. **Gradual canary** — same command with e.g. `@10%` instead of `@0%`:
   real traffic splits between old/new; DO instances are assigned a version
   per deployment and reset once when reassigned (docs: Gradual deployments
   with Durable Objects).
3. **Dashboard** — Workers & Pages → mstar-inspector → Deployments: promote
   a version or adjust the split graphically.

Caveats for this container Worker: only ONE version of the SandboxV1 DO runs
at a time (per-DO assignment, single global class) — a 0% version pinned via
override still boots the container; keep DO-class lifecycle changes out of
verified versions (uploads with lifecycle changes are rejected; deploy them
only via `wrangler deploy`).

## Deploy steps (manual reference)

> The automated path (§ Automated deploy) runs the same sequence in CI —
> image rebuild gate → install → build SPA → render wrangler config → account
> verification → D1 migrations → orphan-App and encryption-key gates →
> review-input R2 bucket → secrets → `wrangler deploy` → smoke →
> review-routing gate → digest record. The steps below are the manual
> equivalent, kept as reference for local runs and for recovering from a
> failed automated deploy.
>
> **Staging environment** — every command below targets the default (staging)
> environment: the staging Worker `mstar-inspector`, the staging database
> (`mstar-inspector-db`), and the `<staging-hostname>` domain. The
> environment-free form in this section (`wrangler deployments list --config
> wrangler.local.jsonc`) resolves the top-level config block; production is a
> separate environment with its
> own Worker, database and workflow (§ Production environment).

Deploy order: code merge → `wrangler deploy --config wrangler.local.jsonc`
(the container image auto-rebuilds when the Dockerfile/build context changed)
→ post-deploy smoke → record the digest.

1. `bun install`
2. `bun run typecheck && bun test` — both must exit 0.

### Sandbox smoke

3. Local sandbox smoke — builds the image and exercises the real sandbox path
   via `wrangler dev` (config `wrangler.smoke.jsonc`, entry
   `src/pipeline/smoke-entry.ts`). The orchestrator reads **shell env only**
   (never Worker secrets, never D1): `SMOKE_APP_ID` + `SMOKE_PRIVATE_KEY`
   (inline PEM or `~`-relative/absolute path — the local orchestrator's
   dual form, resolved by scripts/sandbox-smoke.ts) for the purpose-scoped
   `sandbox-read` installation-token mint — restricted to the one GH_REPO
   repository and asserted read-only against the **returned** grant
   (`assertSandboxGrant`), so a broader or unscoped capability fails the smoke
   closed — plus the required
   `INSTALLATION_ID` (the App installation id to mint the token for) and
   `GH_REPO` (the `owner/repo` the smoke runs against), and the
   optional `SMOKE_ROUTE` (default `/smoke`),
   `ARK_API_KEY` (the operator's own key; required when
   `SMOKE_ROUTE=/smoke-review`, where the orchestrator forwards it to the smoke
   Worker as its `ARK_API_KEY` var and the entry streams it to the in-image
   runner as the **stdin credential payload** — the same channel and shape the
   production consumer builds, with no provider key in the **container exec
   process environment**; the key rides the runner's stdin payload instead).
   **Scope of that guarantee — the container exec process only:** the smoke
   orchestrator itself runs on the operator's machine, holds that same key in
   its own process environment (the `ARK_API_KEY=…` in the command below) and
   forwards it to `wrangler` as a `--var` argv value, so this sentence must not
   be read as protecting the local smoke process, its environment or its argv:
   ```bash
   SMOKE_APP_ID=… SMOKE_PRIVATE_KEY=… INSTALLATION_ID=… GH_REPO=owner/repo \
     bun run scripts/sandbox-smoke.ts
   # /smoke: getSandbox → runCommand(gh pr diff) → destroy
   SMOKE_APP_ID=… SMOKE_PRIVATE_KEY=… INSTALLATION_ID=… GH_REPO=owner/repo \
     SMOKE_ROUTE=/smoke-review ARK_API_KEY=… bun run scripts/sandbox-smoke.ts
   # /smoke-review: full in-image runner (clone + omp review + parse) → destroy
   ```
   `INSTALLATION_ID` / `GH_REPO` are required inputs with no default.
   **The smoke target is fixed, not arbitrary**, and the code *assumes* the
   repository shape rather than verifying it: the PR number is the constant
   `#1`, and the configured repository must carry PR **#1 whose head is the
   `mstar-inspector-seed` branch, based against `main`** — there is no "works
   for any accessible repository" behaviour. `/smoke-review` clones that seed
   branch, fetches `main`, and diffs against it. `/smoke` only reaches the
   clone in its **fallback** path; its primary path runs
   `gh pr diff 1 --repo <repo>` on the same PR.
4. `bun run build:spa && wrangler deploy --config wrangler.local.jsonc` —
   build the SPA assets first
   (`dist/spa` is gitignored — a fresh clone has none, and `wrangler.jsonc`
   serves them via `assets`), then deploy the Worker (webhook face + queue
   consumer + cron trigger). The step also rebuilds/pushes the container
   image when the build context changed. **Copy the image digest from the
   deploy output.** No access list is needed: sign-in is open to any GitHub
   login (§ 6).
5. Record the digest baseline — on the automated path the workflow greps it
   out of the deploy log (`Smoke: image digest`), then writes it to the run
   summary (`$GITHUB_STEP_SUMMARY`) and uploads `deploy-evidence` artifacts;
   the manual equivalent is to copy the digest from the `wrangler deploy`
   output's container summary block (the `registry.cloudflare.com/…@sha256:`
   line).
   **Digest drift check (DOCS-01):** after every deploy, check the live
   version against the recorded baseline —
   ```bash
   wrangler deployments list --config wrangler.local.jsonc   # or: wrangler versions list --config wrangler.local.jsonc
   ```
   The **baseline** is the latest successful run's summary / `deploy-evidence`
   artifact (see § Image pins and digest record) — its digest is the bare
   `sha256:<hex>` the run records; the
   `registry.cloudflare.com/…@sha256:` reference that run's `wrangler deploy`
   printed survives in that run's `deploy.log` (the workflow strips the prefix
   when it writes `image_digest.txt`). There is **no independent live-digest
   source** to compare it
   against: `wrangler containers list --json` reports an empty `image` for
   this Worker's 1.0 `durable_object` application (only the orphaned
   default-policy `mstar-inspector-sandbox` app still carries a reference) —
   it remains useful for application **state** (`name` / `state` /
   `instances` / `version`), not for the digest. Drift is therefore detected by
   deploying and diffing the new run's digest against the baseline; a stale
   baseline makes the "which image is live" audit wrong.

### Sandbox image — U-001 synthesis verification

The image ships `/opt/verify-synthesis.sh` (repo `packages/runner/verify-synthesis.sh`,
COPY'd into the digest — AL-25-3). It replays the U-001 evidence on
ANY image build: per-review models.yml synthesis through the runner's
real `writePerReviewModelsYaml` (a test-fixture base provider — the script
declares `ark-plan` inline, it is NOT a product registry entry — plus the
keyless custom declaration `u001-verify` / `https://example.invalid/v1` /
`verify-model`),
omp SDK `ModelRegistry`
resolution of the synthesized file, and a minimal `createAgentSession` on the
synthesized `agentDir`. Load-level only — no provider call, no network, zero
secrets; idempotent (`/tmp/omp-agent-<uuid>` only, cleaned up). Not a build
gate; run manually after a build/deploy:

```bash
docker run --rm --entrypoint /opt/verify-synthesis.sh <image>
# expect U001_VERIFY=pass and exit 0 (KEY=VALUE evidence lines per layer)
# --entrypoint is required — the image's default command is long-lived
# (`sleep infinity` keeps the container alive) and would never
# surface this one-shot script's exit code.
```

### Sandbox image — non-root runtime, CA entrypoint and build-time assertion

The image runs as the unprivileged `mstar` user (uid/gid 10001), created in
the Dockerfile right after the apt layer. The global Bun CLI install lives at
`/opt/bun-global` (not `/root/.bun`, which is root-only) with its bin dir on
`PATH`, so `mstar` can execute it. `/workspace`, `/opt/omp-agent` and
`/home/mstar` are owned by `mstar`; the installed runtime trees
(`/opt/runner`, `/opt/mstar-harness`, `/opt/bun-global`) and the version file
stay root-owned but are made world-readable (`chmod -R a+rX`).

`ENTRYPOINT ["/usr/local/bin/mstar-entrypoint"]` (`sandbox-image/entrypoint.sh`)
runs as `mstar` before the command (`CMD ["sleep", "infinity"]`). When both
`/etc/ssl/certs/ca-certificates.crt` and the Cloudflare container CA
(`/etc/cloudflare/certs/cloudflare-containers-ca.crt`) are readable, it
concatenates them into `/tmp/mstar-ca-bundle.crt` (mode 644) and exports
`GIT_SSL_CAINFO`, `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` pointing at that
bundle; when the Cloudflare CA is absent it leaves the system defaults in
place and creates nothing. It never rewrites `/etc/ssl/certs` and never runs
`update-ca-certificates` (the container is non-root). The paths can be
overridden through the `CF_CA`, `SYSTEM_CA` and `OUT_BUNDLE` env vars (used by
`tests/contracts/sandbox-image-entrypoint.test.ts`). Those exports apply to
the container main command (`sleep infinity`) started through the entrypoint;
review `exec` processes do not inherit PID 1's environment. Instead the Worker
injects the raw Cloudflare container CA path per exec: the runner gets all
three variables (`NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `SSL_CERT_FILE`),
git clone/fetch gets `GIT_SSL_CAINFO`, and gh gets `SSL_CERT_FILE`. Real exec
environment inheritance and CA trust are verified in staging `external-e2e`.

The build asserts the runtime identity with `RUN /usr/local/bin/verify-nonroot.sh`
after `USER mstar`: uid 10001, user `mstar`, writable `/workspace` and
`/home/mstar`, readable `/opt/runner` and `/opt/mstar-harness`, and a runnable
`mstar --version`. Success prints `NONROOT_VERIFY=pass`.

## Post-deploy smoke

> The Deploy workflow runs the automated smoke on every deploy: healthz
> (3 attempts, 5s apart), cron registration (grep of the deploy log for
> `schedule: */15 * * * *`), and image-digest extraction (grep of the same
> deploy log for the container summary's
> `registry.cloudflare.com/<account>/mstar-inspector…@sha256:<64hex>`
> reference, sorted unique — zero matches or several distinct digests fail
> the run red). Any failure turns the run red and stops. The manual checks
> below are extra / local investigation steps, not the workflow smoke — for
> local runs and for investigating a red run.
>
> **Staging environment** — the manual checks below read the staging database
> (`mstar-inspector-db`) and the staging Worker `mstar-inspector`, which the
> flag-free commands resolve. Investigating a red **production** run uses that
> Worker's own resources — § Production red-run equivalents at the end of this
> section.
>
> **URL permanence:** `/dashboard` and `/dashboard/apps` are not pages — both
> answer one 302 redirect to the addressed workspace's repository overview
> (`/dashboard/<workspaceRef>/repos`). `/dashboard/apps/<appId>` still serves
> the legacy App detail page; the workspace-scoped App page is
> `/dashboard/<workspaceRef>/apps/<appId>?tab=settings|installations|delivery`.
> Do not re-introduce the bare root paths.

1. **Cron triggers registered** — the `wrangler deploy` output lists both cron
   triggers, `*/15 * * * *` and `* * * * *` (also visible in the dashboard under
   Workers → mstar-inspector → Settings → Triggers). `*/15` drives the failure
   sweep and reconcilers; `* * * * *` is the Check recovery lane's own cadence
   (§ Cron failure sweep, § Check recovery). The sweep is quiet below threshold:
   no log line is expected on a healthy system (`src/worker/sweep.ts` emits only
   the breach event / warns).
2. **D1 migration check (real D1)** — verifies migration 0010 applied and the
   sweep's signal table is queryable:
   ```bash
   wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --command \
     "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
   wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --command \
     "SELECT COUNT(*) AS n FROM review_failures"
   ```
   `review_failures` must be present and the count queryable.
3. **End-to-end review (v0.6 `modelOverrides` pin)** — with the target's
   effective pause on and the global `review_global` flag enabled (the target
   pause and the global switch each close the enqueue face — a paused target
   or a flag-off server ignores every webhook), open or update a test PR on an
   installed repo and confirm the review comment lands (the App's trigger mode
   must cover the event — the default `every_push` auto-triggers on
   open/update; from any mode, a PR comment @mentioning the App's bot forces a
   run, subject to the workspace bot-PR policy — § Review triggers (per
   target)). To pin per-role overrides end-to-end, first configure a seat
   chain on the dashboard (a named chain in `bot_model_chains` plus the seat's
   reference row in `bot_model_chain_seats`) for the test Bot: the consumer
   materializes it into the runner input JSON
   (`src/pipeline/consumer.ts` `resolveModelOverrides`) and the in-image
   runner resolves it (`packages/runner/src/runner.ts`). Runner code is baked into the
   image (`COPY packages/runner/src`), so this check is what proves the rebuilt image
   actually carries the v0.6 runner. Note: `reviews.model` records the
   effective BASE chain head only — overrides are deliberately not
   column-reflected (consumer.ts put call), so verification is the completed
   review + `wrangler tail --config wrangler.local.jsonc` runner evidence, not the column.
4. **Confirm the D1 row:**
   ```bash
   wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --command \
     "SELECT id, model, skill_version FROM reviews ORDER BY reviewed_at DESC LIMIT 1"
   ```
   `model` is the effective chain head selector (NULL survives only on
   pre-cutover historical rows — AL-24-4; chain-less Apps fail closed with no
   in-image default — AL-24-5).
5. **Review routing gate** — `review.route.workflow` is deployment-owned: the
   workflow's `Open the review routing gate` step writes `on` after a
   successful deploy, and the operator console reports the gate read-only (no
   toggle; `PATCH /_internal_admin/api/runtime` refuses `routeWorkflow` and
   names the deploy pipeline as the owner). A closed gate (`off`, absent, or an
   unreadable row) is not a silent stop: the queue handler settles every
   delivery with a `review.blocked.deployment_gate` failure row and a paused
   Check, then acks it. Confirm the row:
   ```bash
   wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --command \
     "SELECT key, value FROM review_runtime_settings WHERE key = 'review.route.workflow'"
   ```
   `value = on` after every deploy; anything else means the pipeline step did
   not run (production reads `mstar-inspector-prod-db --env production`).

   Two gate facts an operator must know:

   - **A hand-closed gate does not survive a deploy.** The step is an upsert
     (`INSERT … ON CONFLICT(key) DO UPDATE SET value = 'on'`), so a manually
     written `off` is re-opened by the next deploy. To stop reviews, use the
     platform switch (`review_global`) — that is the operator-owned switch.
   - **The first deploy of an environment has a narrow window.** The Worker
     serves as soon as `wrangler deploy` finishes, and the gate step runs after
     it. Until the step writes the row, queued deliveries are settled as
     blocked (durable failure row + paused Check), not routed. The window is the
     gap between those two steps on an environment whose row does not exist yet;
     every later deploy starts from `on` and has no such gap.

   **A manual `wrangler deploy` must open the gate itself.** The workflow's
   `Open the review routing gate` step is the only pipeline writer; a hand-run
   deploy leaves the row absent or stale, and the queue settles every delivery
   as `review.blocked.deployment_gate`. Run the same idempotent SQL after the
   deploy (staging shown; production adds `--env production` and reads
   `mstar-inspector-prod-db`):
   ```bash
   bunx wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --file scripts/review-route-gate.sql
   ```

   **"Deployment gate closed" is not "state unreadable".** A closed gate is a
   proven cause and deliveries are settled with a
   `review.blocked.deployment_gate` row and a paused Check. That covers an absent
   row, a stored `off`, and a readable row whose value is neither (`untrusted`):
   the gate's documented answer for an unreadable VALUE is the safe default
   `off`, so it is closed, not unknowable. Only a read that could not happen —
   the gate row or `server_flags` unreachable (`read-failed`) — is not a cause:
   nothing is routed, nothing is settled, the batch throws and the queue
   redelivers it. The console reports that as `unreadable-state`, and the runbook
   answer for it is "retry the read", not "open the gate".

### Production red-run equivalents

> **Production environment** — these commands read the production Worker
> `mstar-inspector-production` and the production database
> (`mstar-inspector-prod-db`), for investigating a red `deploy-prod.yml` run.
> They are not the staging checks above.

```bash
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
  "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
  "SELECT COUNT(*) AS n FROM review_failures"
wrangler tail --env production --config wrangler.local.jsonc
```

`review_failures` must be present and the count queryable. `wrangler tail
--env production --config wrangler.local.jsonc` streams the production Worker's
log — the same evidence the staging checks read from
`wrangler tail --config wrangler.local.jsonc`.

### Cloudflare-native review log access (read-only runbook)

This is the default operator path for one review attempt. It uses Cloudflare's
native Dashboard surfaces; it does not add a product log API, log CLI, custom
query service, Tail Worker or default Logpush pipeline. The repository
configuration enables persisted Workers Logs, Issues, 30-day Workflow
success/error retention and explicit Container observability for staging and
production. This change creates no live Cloudflare resource: saved queries,
monitors, automations and credentials below are operator steps and have not
been executed here.

#### Environments

| | Staging | Production |
|---|---|---|
| Worker | `mstar-inspector` | `mstar-inspector-production` |
| Workflow | `mstar-inspector-review-attempt` | `mstar-inspector-production-review-attempt` |
| D1 | `mstar-inspector-db` | `mstar-inspector-prod-db` |
| Queue / DLQ | `review-queue` / `review-dlq` | `review-queue-prod` / `review-dlq-prod` |
| Container application | `mstar-inspector-sandbox-v2` | `mstar-inspector-production-sandboxv1-sandbox` |

The Workflow instance id is the attempt UUID. `attempt_id` is the correlation
key in Workers Logs and D1; `delivery_key` covers facts emitted before the
attempt exists and remains available through the existing handoff backfill.

#### Permissions and retention

- **Dashboard:** the operator needs account membership with access to the
  relevant Worker/Observability, Workflows, D1 and Queues pages. Dashboard
  access is account-scoped; this runbook does not grant a role.
- **Query Builder API, only if used outside the Dashboard:** Cloudflare's
  documented Workers Observability query permission is `Observability Write`
  or `Workers Observability Write`. Wrangler OAuth login does not imply either
  permission. Do not create or share a token during an incident without the
  account owner, and never expose an operator token to end users.
- **D1 Console:** use an account role that can read the target database; D1
  Read/Write permissions apply as appropriate to the operator's role. The
  queries in this runbook are read-only.
- **Workers Logs and Containers logs:** retained for at most **7 days**.
- **Workflow instance state and logs:** **30-day** success and error retention
  is configured for both environments.
- **D1 `review_attempt_events`:** rows become prune-eligible after **30 days**.
  The fifteen-minute prune pass is a throughput ceiling, not a guarantee that
  every row survives exactly 30 days; sustained arrival above the prune ceiling
  can leave older rows in the table.

Evidence order for one attempt is **Workflow instance → Workers Logs projection
→ D1 Console ledger → Queues/Containers as needed**. A native log gap does not
erase the D1 event, and a D1 row does not contain the Workflow platform's full
step/retry history.

#### Investigate one attempt

1. **Workflow instance history.** Open **Workers & Pages → Workflows → the
   Workflow name above**, then open the instance whose id is the attempt UUID.
   Read step state, retries, errors and output. This is the first stop for a
   stuck or failed attempt and remains available for the configured 30-day
   window.
2. **Workers Logs projection.** Open **Workers & Pages → the Worker →
   Observability → Overview** in Query Builder, or the account-level
   **Workers & Pages → Observability → Queries** page. Filter
   `$metadata.service` to the deployed Worker name and `attempt_id` to the
   attempt UUID. Cloudflare orders retained logs by log emission/ingestion,
   not by attempt-event chronology. In the **Events** tab, display the
   mirrored `ts` field and sort by it for a projected event-time view; use the
   **Invocations** tab to see related logs together. Add
   `log_type = "review_attempt_event"` when only the compact D1-event mirror is
   wanted. D1's `ORDER BY ts_ms, id` remains the canonical chronological
   reconstruction.
3. **Canonical D1 ledger.** Open **Workers & Pages → D1 SQL database → the
   database above → Console**. Run the read-only query below, substituting the
   attempt UUID and, for pre-admission facts, the delivery key:

   ```sql
   SELECT id, ts_ms, source, event, attempt_id, delivery_key,
          workflow_instance, phase, stage, outcome, error_code,
          duration_ms, data_json, content
   FROM review_attempt_events
   WHERE attempt_id = '<attempt-uuid>'
      OR (attempt_id IS NULL AND delivery_key = '<delivery-key>')
   ORDER BY ts_ms, id;
   ```

   To check prune pressure, inspect row count and oldest retained timestamp:

   ```sql
   SELECT COUNT(*) AS rows, MIN(ts_ms) AS oldest_ts_ms
   FROM review_attempt_events;
   ```

   Settlement kind is canonical D1 data, not a Workers Logs mirror field.
   Distinguish `ok`, `unknown` and `budget-exhausted` with:

   ```sql
   SELECT id, ts_ms, event, outcome,
          json_extract(data_json, '$.kind') AS settlement_kind,
          data_json
   FROM review_attempt_events
   WHERE attempt_id = '<attempt-uuid>'
     AND event = 'workflow_settlement_finished'
   ORDER BY ts_ms, id;
   ```

   Budget markers are also canonical D1 data. Ordinary `events`, `chunks`
   and `backfill` markers are generated by the SQL insert path; only the
   `handoff` cut arrives as an input event and is mirrored. The separate
   `attempt_log_backfill_dropped` Worker warning is not a
   `log_budget_exhausted` row. Because the mirror omits `data`, Workers Logs
   cannot distinguish cut kinds. Query the canonical markers with:

   ```sql
   SELECT id, ts_ms, event,
          json_extract(data_json, '$.cut') AS cut,
          json_extract(data_json, '$.limit') AS limit_value,
          json_extract(data_json, '$.events') AS events,
          json_extract(data_json, '$.dropped_batches') AS dropped_batches,
          json_extract(data_json, '$.dropped_bytes') AS dropped_bytes,
          data_json
   FROM review_attempt_events
   WHERE attempt_id = '<attempt-uuid>'
     AND event = 'log_budget_exhausted'
   ORDER BY ts_ms, id;
   ```

4. **Queue health and dead letters.** Open **Workers & Pages → Queues → the
   queue above**. Inspect backlog, oldest-message age, consumer concurrency,
   lag, retries and dead-letter outcomes, then open the DLQ for its current
   messages. The Dashboard exposes current queue state and metrics, not a
   durable message history or native replay. A DLQ message without an active
   consumer is deleted after four days.
5. **Container application output.** Open **Workers & Pages → Observability →
   Logs**, select the `containers` dataset and filter/search for the container
   application or attempt UUID where that text is present. Container fields
   are account-dependent; use dataset discovery or text search rather than
   assuming a structured `attempt_id` column. This surface covers the
   container application's own output. The paid runner's piped stderr is
   forwarded through the existing sanitized Durable Object → Workers Logs
   path and is queried in Workers Logs, not relied on as Container logs.

#### Saved queries and native views

Save reusable Query Builder queries at the account level from the **Queries**
tab. These definitions use the structured fields emitted by the Worker; use
the visual builder's field picker and preview before saving. Queue health is a
native Queues Dashboard view, not a Workers Logs saved query. Query Builder's
`$metadata.service` filter selects the deployed Worker; it does not imply that
the SQL dataset used by Monitors has the same field spelling.

Cloudflare log emission/ingestion order is not attempt-event chronology. For a
projected event-time view, display the mirrored `ts` field and sort by it; for
canonical reconstruction, use D1 `ORDER BY ts_ms, id`.

| Saved query or view | Surface | Definition | Use |
|---|---|---|---|
| `review-attempt-timeline` | Workers Logs | `$metadata.service = "<worker>"` AND `attempt_id = "<attempt UUID>"`; Events tab, display and sort by mirrored `ts` | Projected event-time view; not canonical chronology |
| `review-attempt-event-projection` | Workers Logs | Timeline filters AND `log_type = "review_attempt_event"` | Compact mirror only; full payload stays in D1 |
| `review-runner-stderr` | Workers Logs | Worker filter AND `attempt_id = "<attempt UUID>"` AND `event = "runner_stderr"` | Sanitized forwarded runner stderr lines |
| `review-step-failures` | Workers Logs | Worker filter AND `log_type = "review_attempt_event"` AND `event = "workflow_step_failed"` | Workflow step failure events; inspect the Workflow instance for retry/error detail |
| `review-unresolved` | Workers Logs | Worker filter AND `event = "review_unresolved"` | Handled/unknown signal, not settlement kind; classify settlement with the D1 settlement-kind query above |
| `review-sandbox-teardown-unproven` | Workers Logs | Worker filter AND `event = "sandbox_teardown_unproven"` | Unproven teardown warning, not a settlement result |
| `review-settlement-activity` | Workers Logs | Worker filter AND `log_type = "review_attempt_event"` AND `event = "workflow_settlement_finished"` | Settlement event activity only; `data.kind` is unavailable in Workers Logs |
| `review-budget-cut-activity` | Workers Logs | Worker filter AND `event = "log_budget_exhausted"` | Mirrored handoff-cut input activity only; not all markers and cut kind is unavailable |
| `review-backfill-drop-warning` | Workers Logs | Worker filter AND `event = "attempt_log_backfill_dropped"` | Separate Worker warning for backfill rows dropped by the SQL path |
| Settlement kind | D1 Console | `event = "workflow_settlement_finished"` with `json_extract(data_json, '$.kind')` | Canonical settlement kind lookup |
| Budget markers | D1 Console | `event = "log_budget_exhausted"` with `json_extract(data_json, '$.cut')` | Canonical cut-kind lookup, including SQL-generated markers |
| Queue health | Queues Dashboard | Queue → metrics and DLQ views described above | Backlog, lag, retries and current DLQ outcomes |
| Container output | Observability Logs | Dataset `containers`; application filter or text search for the attempt UUID | Container application output, not the piped exec transport |

#### Issues and Monitors

**Issues** is enabled in both environment configurations. Open **Workers &
Pages → the Worker → Issues** to review grouped uncaught exceptions, failed
invocations, HTTP `5xx` responses and error-level logs. An Issues automation
can notify a webhook, chat service or incident-management tool; an occurrence
threshold of `1` reports the first occurrence, and a recurrence trigger can
report an issue that returns after inactivity. Creating or changing an
automation is a separate operator action.

**Monitors** are for threshold-based log signals. Open **Alerts → Monitors →
Create a Monitor**, choose **Threshold**, select the dataset, use `COUNT` as
the metric, and add only fields confirmed by dataset discovery or the visual
builder. The scope-field names below are placeholders, not assumed SQL column
names: identify the actual Workers Logs service/script field and set it to the
selected deployed Worker. An environment-specific Container Monitor must not
be saved unless the selected application can be verified as the query scope
through a discovered application field. Error-level and text-search filters
are signal filters, not scope. If no application field exists, label any
fallback explicitly as account-wide or use another scoped signal. Do not copy
Query Builder's `$metadata.service` spelling into the SQL dataset without
discovery. Preview the query before saving.

Workers Logs monitors cannot detect settlement kind or budget cut kind because
the mirror omits `data`; use the canonical D1 queries above for those
classifications. `review_unresolved` is a handled/unknown signal, and neither
it nor any other activity monitor establishes settlement kind.

| Monitor | Dataset | Required scope filter | Signal filter | Example threshold |
|---|---|---|---|---|
| Settlement activity (not kind) | Workers Logs | Discovered Worker service/script field = `"<worker>"` | `log_type = "review_attempt_event"`, `event = "workflow_settlement_finished"` | 15-minute window, value `> 0` |
| Workflow step failures | Workers Logs | Discovered Worker service/script field = `"<worker>"` | `log_type = "review_attempt_event"`, `event = "workflow_step_failed"` | 15-minute window, value `>= 1` |
| Unresolved review warnings (handled/unknown) | Workers Logs | Discovered Worker service/script field = `"<worker>"` | `event = "review_unresolved"` | 15-minute window, value `>= 1` |
| Unproven sandbox teardown | Workers Logs | Discovered Worker service/script field = `"<worker>"` | `event = "sandbox_teardown_unproven"` | 15-minute window, value `>= 1` |
| Mirrored handoff-cut activity | Workers Logs | Discovered Worker service/script field = `"<worker>"` | `event = "log_budget_exhausted"` | 15-minute window, value `> 0`; excludes SQL-generated ordinary markers |
| Backfill drop warning | Workers Logs | Discovered Worker service/script field = `"<worker>"` | `event = "attempt_log_backfill_dropped"` | 15-minute window, value `> 0` |
| Repeated Container errors | `containers` | Verified discovered Container application field = `"<container-application>"`; otherwise do not save as environment-specific | Discovered error-level/error field, or validated text search; these are signal filters, not scope | 15-minute window, value `>= 3` |

Use an execution interval supported by the selected dataset and no longer
than the evaluation window. Head-based sampling can omit individual warnings,
so a monitor proves that its matched retained logs crossed the threshold, not
that every matching event was retained. Dataset and field availability depend
on the account plan and permissions; do not invent a custom SQL schema.

#### Limits and optional export

- Native Workers/Containers logs expire after seven days. Older investigations
  use D1 and Workflow history within their own windows.
- D1's 30-day boundary is prune eligibility, not observed retention. Monitor
  table size and oldest-row age.
- Queues provides current DLQ messages and metrics, not message history or a
  native replay operation.
- Container observability is explicit for each Durable Object-managed
  container entry. It is not a guarantee that piped `exec()` streams appear in
  the `containers` dataset.
- Logpush or OpenTelemetry export is optional only when a separately approved
  requirement exceeds native retention. Logpush does not query or backfill
  native logs, and Workers Trace Events Logpush requires Workers Paid. A Tail
  Worker is not the default access path.

## Multi-App go-live

> This section activates the multi-App platform on a deployed Worker — the
> `DASHBOARD_ENCRYPTION_KEY`, the dashboard registration flow, the per-App
> webhook repoint, and the R1/R2 verification pins. Run AFTER § Deploy steps
> and § Post-deploy smoke (the full forward-only migration chain in
> [`migrations/`](../migrations/) must be live); the live execution is
> QA-coordinated.

### 1. Set DASHBOARD_ENCRYPTION_KEY

The multi-App registry stores each App's private key and webhook secret
encrypted in D1 (migration 0004). The master key is the
`DASHBOARD_ENCRYPTION_KEY` Worker secret: **standard base64 of exactly 32
bytes** (AES-256-GCM; `src/dashboard/secretbox.ts` `KEY_BYTES = 32` — a
missing, non-base64, or wrong-length value throws `SecretboxKeyError` on
first use). Encryption-dependent dashboard routes (manifest commit, App
settings) fail **closed with 5xx** when it is missing or malformed — the
hold is kept and nothing is stored, so fixing the env makes the retry
succeed.

The same secret is also the root key of the Ops control-plane key pool: every
operator-minted Ops signing key is stored in `ops_control_plane_keys`
(migration `0173`) as a `secretbox` envelope under `DASHBOARD_ENCRYPTION_KEY`,
bound to its row by an AAD, and the signed `/api/ops/commercial/*` surface
decrypts that pool on every request
(`docs/specs/architecture/operator-admin-surface.md` § 3.10 and § 3.11). No
second secret is added. Two operational consequences follow. The Ops key mint
at `/_internal_admin/ops-keys` fails closed with
`503 ops_control_plane_unconfigured` while this key is missing or malformed.
And because `secretbox` has no re-wrap, replacing the key leaves every stored
Ops credential undecryptable — `503 ops_control_plane_unavailable` — until the
operator revokes the pre-change rows and mints replacements: revoke before
mint whenever the five-key active pool is full, in the order the
[signed Ops control plane](../.agents/adr/implemented/architecture/2026-12-21-signed-ops-control-plane.md)
record states.

The deploy **refuses a malformed key before it deploys anything**. Both deploy
workflows run `bun scripts/assert-encryption-key.ts` as a pre-deploy gate, in
the same position as the zero-orphan gate (§ Gate ordering). It binds the value
through `createSecretbox` — the runtime's own parser, never a second
base64/length rule — encrypts a fixed plaintext and decrypts it back, and exits
`1` naming the required shape and the observed byte length (never the value).
It reads no database, so the gate also holds on production's empty first D1.
The result is the failure you want: a red deploy, instead of a green one whose
every encrypted write answers 500.

```bash
# Generate: base64 of exactly 32 random bytes
openssl rand -base64 32
```

Set it as a **GitHub Secret** (`DASHBOARD_ENCRYPTION_KEY`) — the Deploy
workflow injects it on the next deploy (never in git; `.dev.vars` for local
`wrangler dev`). The manual `wrangler secret put` below is the local/fallback
form: it targets the default (staging) environment, while production's value is
set through the GitHub Secret above:

```bash
wrangler secret put DASHBOARD_ENCRYPTION_KEY --config wrangler.local.jsonc
```

This key is a plain Worker secret (no key script — the `bun run keys`
worker-secret face was retired; provider keys are per-App now).
It is independent of `DASHBOARD_SESSION_SECRET` (session HMAC) — never reuse
either key for the other duty (rotation stays decoupled).

### 2. Register an App from the dashboard

Prerequisites: dashboard OAuth (`OAUTH_CLIENT_ID` /
`OAUTH_CLIENT_SECRET`), `DASHBOARD_SESSION_SECRET`, a GitHub login (any login —
sign-in is open, and the login that creates the workspace owns it),
`DASHBOARD_ENCRYPTION_KEY` set, and D1 migrations applied through the **full
forward-only chain in [`migrations/`](../migrations/)** — not a historical
prefix. The chain carries the finding-lifecycle/publication journal, the Check
registry, target trigger-mode and 6-bit review-config override columns, removal
tombstones, the per-key provider and model-evidence tables, the workspace and
Bot split, workspace bot-PR policy, review rules, rerun badge settings and MCP
OAuth. A missing migration fails the affected surface closed (the dashboard
settings faces error, the provider faces fail closed, and sign-in tombstone
reads fail closed); inspect the applied head with
`wrangler d1 migrations list mstar-inspector-db --remote --config wrangler.local.jsonc`
(staging) when in doubt.

1. **Sign in and create a workspace** — open `/dashboard/login` and complete
   the GitHub OAuth flow. Any GitHub login is admitted
   (`signInDashboardUser`, `src/dashboard/users.ts`): an existing
   `users` row wins (allow, no promotion); a login whose removal is
   on record is denied; anything else gets a `member` row. Sign-in joins
   nobody to a workspace — a login with no membership lands on the shell's
   **Create a workspace** form, and the creator becomes that workspace's
   `owner`. Authority is workspace-scoped from then on: invite people from the
   workspace Members page, and the last owner cannot be removed or demoted.
2. **Create GitHub App** — on the dashboard workbench (`/dashboard`, the
   Apps-first home) click **Create GitHub App**. The dashboard mints the App's
   row id (`crypto.randomUUID()`, no DB lookup) and POSTs the App manifest to
   `https://github.com/settings/apps/new` — the manifest's webhook URL is the
   App's OWN route `{origin}/webhook/{workspace_id}/{app_id}`
   (`src/dashboard/manifest.ts` `buildManifest`); the same manifest sets the
   App's **setup URL** to `{origin}/setup/{app_id}` — one URL per App, since
   every consumer installing a shared App arrives at it — so a fresh install
   returns to mstar and offers the claim for one of the installer's managed
   workspaces (§ 2c), and the App's **User authorization callback URL** to
   `{origin}/dashboard/oauth/app-callback` — the redirect the per-repository
   claim authorizes through (§ 2d). Confirm the requested
   permissions on GitHub — `contents: write`, `metadata: read`,
   `pull_requests: write`, `issues: write`, `checks: write` (rationale, the
   Worker-only `contents: write` boundary and the advisory Check semantics:
   § GitHub App permissions above).
3. **Manifest commit** — GitHub redirects back to
   `/dashboard/manifest/callback`; the dashboard exchanges the code, parks
   the credentials in the single-use hold cookie, and shows the confirm
   page (App id / name / slug / webhook URL — never the PEM, the webhook
   secret or the OAuth client secret). Submit the confirm form
   (`/dashboard/manifest/commit`): the PEM, the webhook secret and the App's
   OAuth **client secret** are encrypted with `DASHBOARD_ENCRYPTION_KEY` (AAD
   rowKey = the row PK, which IS the app id minted at start and carried in
   the manifest's webhook URL) — `github_apps.client_id` in plaintext, the
   secret as `github_apps.client_secret_enc` — and ONE `github_apps` row is
   written. Missing key → 500 fail-closed, hold kept
   (fix the env, then resubmit). The new App's **App settings** tab shows
   **Client secret configured** at once — per-repository claims need no
   manual step on a manifest-created App (§ 2d is for existing Apps only).
4. **Confirm the row + delivery health** — the success page shows the slug
   and webhook URL. Verify in D1 (grab the `id` — the R1 pin below needs
   it):
   ```bash
   wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
     "SELECT id, github_app_id, name, status, created_by, created_at FROM github_apps ORDER BY created_at DESC LIMIT 1"
   ```
   Healthy — exactly one row (the App just committed; the query caps at
   `LIMIT 1`). Zero rows means the manifest commit produced no App (the
   confirm form was not submitted, or the missing/malformed
   `DASHBOARD_ENCRYPTION_KEY` 500 held) — re-check step 3.
   The Apps list now shows the new App with `delivery never` (no
   `webhook_deliveries` rows yet — the healthy pre-traffic state). The Bot
   page (`/dashboard/<workspaceRef>/bots/<botId>`) is where the model chain,
   per-role overrides and provider keys are configured; the App page
   (`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`) owns only the
   GitHub identity settings (name, client id/client secret, webhook,
   visibility).

### 2b. When a permission is missing from an existing App

An installation token is granted as ONE set. If any requested value exceeds what
the App declares or the installation approved, GitHub refuses the whole mint
(`create-an-installation-access-token-for-an-app`, 403) and the review never
starts — no partial grant, no degraded mode. The recorded failures show
`stage: pipeline` with that message.

Two places must agree, in this order:

1. **App declaration** — `https://github.com/settings/apps/<app-name>/permissions`.
   The locked set is the table under § GitHub App permissions above. An App made
   by hand rather than through the manifest flow can differ here; `contents`
   declared as *read* while `REVIEW_WRITE_PERMISSIONS` asks for *write* is the
   concrete case that produced the 403 above.
2. **Installation approval** — after the declaration changes, every installation
   still has to accept it:
   `https://github.com/settings/installations/<installation_id>`. The page shows
   a pending permission review until it does. Until then the mint keeps failing
   even though the App declaration looks right.

Verify against the live declaration, not the docs:

```bash
gh api /apps/<app-name> --jq '.permissions'
```

A mismatch with the § GitHub App permissions table is the cause; a match means
the install approval in step 2 is still pending.

### 2c. Existing App: set the setup URL so a fresh install claims itself

An App claims automatically only when its GitHub App settings carry the setup
URL GitHub redirects to after installation. The manifest sets it for a new App;
an App registered through an older dashboard or by hand has none, and the Worker
cannot write it: GitHub's REST API exposes `GET /app` and no `PATCH /app`.

1. Open the App settings tab
   (`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`) as a workspace
   manager and read the **Webhook URL**. Its path is
   `/webhook/<workspace_id>/<app_id>`; the third segment is the App's internal
   row id, and the setup URL is `{origin}/setup/<app_id>` — the App only,
   because one GitHub App has one setup URL and every consumer installing a
   shared App arrives at it; the segment is never a GitHub slug or the numeric
   App ID.
2. In the GitHub App settings (`https://github.com/settings/apps/<app-name>`),
   under **Post installation**, set **Setup URL** to that value and save. Leave
   **Redirect on update** off — only a fresh install redirects.
3. Verify: a new installation returns to a confirmation page showing the
   installation's GitHub account, where the signed-in manager picks one of
   their claimable workspaces (one form per candidate, even a single one),
   confirms, and finishes the GitHub authorize step-up. Nothing is backfilled
   for installations that already exist. (An App that already stores a client
   secret shows its repository list on that page instead — § 2d.)

What an App without the setting keeps, and what it does not:

- A **shared** App **without** a stored client secret keeps the manual path:
  the **Installed** tab (and the settings install block) lists the unbound
  installations with the claim action, backed by
  `POST /api/apps/:appId/bind-installation` — the installation-wide org-admin
  claim. That route is shared-only.
- A **shared** App **with** a stored client secret has no manual path: the
  bind route answers `409 repo_claims_available` (an installation-wide bind
  would overlap the per-repository claims), so the setup URL is the only
  claim route — set it here before the creator sets the secret (§ 2d).
- An **owned** App has no claim action and needs none to review. App creation
  already writes the owner's install state, and the App owner is admitted on
  every repository of its own App, so its installations review; only the
  installation-account record (`bound_workspace_id`) is missing until a
  claim happens — automatic claim is a convenience there, not a prerequisite.

### 2d. Existing App: set the Redirect URI + client secret once

Per-repository claims — a repository admin claims the repositories they
administer, without organization-admin rights — authorize through the App's
own OAuth client. GitHub needs the App's **User authorization callback URL** to
point at the dashboard, and mstar needs the App's **client secret** to exchange
the code. A manifest-created App carries both from creation (§ 2 steps 2–3).
An App registered through an older dashboard or by hand has neither, and
GitHub returns a client secret only when it is generated, so the App's
**creator** completes this once:

1. In the GitHub App settings (`https://github.com/settings/apps/<app-name>`),
   under **Identifying and authorizing users**, set **Callback URL** to
   `https://<worker-host>/dashboard/oauth/app-callback` and save.
2. On the same page, under **Client secrets**, generate a new client secret and
   copy it — GitHub shows it only once.
3. In mstar, open the App's **App settings** tab
   (`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`) as the App creator
   who is a workspace manager of the workspace that **owns** the App. The **Client
   secret** input is rendered only for that viewer; paste the secret and save.
   The first save also reads the App's Client ID from GitHub (`GET /app`) — it
   is never typed and never overwritten afterwards — and the page then shows
   **Client secret configured**. The value is stored encrypted
   (`DASHBOARD_ENCRYPTION_KEY`) and is never shown again.

What to expect:

- Any other viewer — another manager of the owning workspace, or the creator
  on a workspace that does not own the App — sees the status line and a hint
  naming the App creator. The API answers `403 not_app_creator` for a
  non-creator in the owning workspace, and `403 forbidden` for a manager of a
  workspace that only installs the App (the creator included).
- Until the secret is stored the App keeps the installation-wide org-admin
  claim (§ 2c). A repository admin who is not an org admin sees the org-admin
  notice with a hint that the App creator must complete this step.
- The symptom of a missing Callback URL is GitHub refusing the authorization
  with a `redirect_uri` error **before** any callback — nothing is claimed. A
  secret rotated on GitHub but not re-saved here fails the exchange with
  `incorrect_client_credentials` (a 502 error page, zero claims,
  `github_error` in the `dashboard_oauth` log); paste the new secret the same
  way.
- An installation already claimed the org-admin way keeps reviewing every
  repository; its setup page reports it as fully claimed and offers no
  repository claim.
- Enforcement is mstar's, not GitHub's: the App's installation token still
  reaches every repository the installation selects. mstar limits target
  creation, the add-repository listing and webhook delivery to the claimed
  repositories; an organization that needs a hard boundary between workspaces
  installs separate GitHub Apps.

### 3. Repoint the webhook + R2 checklist

A freshly manifest-registered App needs no repoint — the flow already set
the per-App webhook URL on GitHub. Repointing applies when an App was
created with a different URL or the Worker host changed:

1. Open the GitHub App settings page
   (`https://github.com/settings/apps/<app-name>`).
2. Under **Webhook**, set **Webhook URL** to
   `https://<worker-host>/webhook/<workspace_id>/<app_id>` (the exact URL the
   dashboard success page / the App settings card prints — both segments are
   internal ids, never a GitHub slug) and save.

**R2 checklist** (the delivery-health verification face — run after any repoint
or when deliveries look dead):

| Check | Where | Healthy state |
|---|---|---|
| Review switch | Repository target settings (`review_targets.review_enabled` when mask bit 32 is set, otherwise `workspaces.default_review_enabled`) | On (`1`) for a target that should review. A paused target (`0`) ignores every verified delivery with 2xx and records `paused`/`ignored` rather than `ok`. `github_apps.review_enabled = 0` still pauses that App as well. The `review_global` server flag closes the enqueue face for every App (absent row = enabled, records `paused` too) |
| Webhook URL | GitHub App settings → Webhook | `https://<worker-host>/webhook/<workspace_id>/<app_id>` — the per-App route (both segments must match the App's settings card) |
| Webhook secret | GitHub App settings → Webhook | A secret is set (masked). The manifest flow's GitHub-generated secret is stored encrypted in the dashboard; changing it on GitHub without updating the dashboard breaks signature verification → `rejected` (401) deliveries |
| Active | GitHub App settings → Webhook | The **Active** checkbox is on and the App is not suspended; the dashboard row's status is `active` (a disabled row 404s the per-App route) |
| Delivery health | Dashboard Apps list health column + settings recent-deliveries panel | Recent rows show `ok` / `ignored` / `paused` outcomes; NO `N rejected in 24h` badge; the latest row's relative time is recent |

The dashboard face is the ground truth: every VERIFIED per-App delivery
lands a `webhook_deliveries` row (best-effort, `src/worker/index.ts` per-App
face — `ok` / `paused` / `ignored` / `rejected`; the retired legacy face
recorded nothing by design, AL-20-1 — archaeology). A `rejected` row with 401 = signature
mismatch (secret drift); 400 = malformed payload; 500 = the App's stored
secret is missing/empty/default. Pre-classify failures (unknown webhook
path, disabled App, decrypt failure) record NO row — they surface in the
Worker logs, not the panel. No rows at all = GitHub is not posting (URL
wrong, App suspended, or the event never fired). Confirm the per-App row
(`review_enabled` matches operational intent and the App is active); a paused
App records rows, so zero rows is never a pause.

### 4. R1 pin: reviews.model vs configured chain head

The R1 pin proves the per-Bot model configuration reaches the review and is
recorded. `reviews.model` records the **effective BASE chain head** — the
first selector of the App's stored model chain. AL-24-5:
there is no deployment-level chain to fall back to — an App with no chain
fails its reviews closed (structured `review_failures` row, `stage=pipeline`,
retry → DLQ), so a successful review ALWAYS has a non-NULL `model` (NULL
survives only on pre-cutover historical rows — AL-24-4; see
`src/pipeline/consumer.ts` `assertAppConfigComplete`/`effectiveModelChain` +
`chainHeadSelector`). The same gate checks every per-role override selector
chain: an override referencing a provider with no configured key fails
closed the same way (Bugbot 7aaf18f4).
Per-role overrides (the seat references in `bot_model_chain_seats`; the
pre-`0017` `app_model_roles` rows were backfilled into named chains and are
read-retired) are deliberately NOT column-reflected — pin those with the
completed review + `wrangler tail --env production --config wrangler.local.jsonc` runner evidence, not the
column.

1. **Configure the chain** — on the Bot page, set **Model chain**
   to a distinctive chain, e.g. `openai/gpt-5, anthropic/claude-sonnet-4-5:thinking`
   and save. The head (the first selector) is what the column must show. Every
   provider named here needs a key in the Bot's own config.
2. **Real PR** — with both review controls open (that App's `review_enabled`
   and the `review_global` flag, § Secrets and vars inventory), open or update
   a PR on an installed
   repo of that App (default `every_push` mode auto-triggers; from any
   mode, a PR comment @mentioning the App's bot works too — subject to the
   workspace bot-PR policy — § Review triggers (per target)).
3. **Assert the column** — the review lands and the row records the chain
   head:
   ```bash
   wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
     "SELECT model, skill_version, reviewed_at FROM reviews WHERE app_id = '<app-id>' ORDER BY reviewed_at DESC LIMIT 1"
   ```
   `model` must equal the configured chain head (`openai/gpt-5` in the
   example); NULL means no chain was picked up (check the settings save and the
   precedence in `effectiveModelChain`). The triggering delivery is visible in the same
   window:
   ```bash
   wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
     "SELECT outcome, event_name, status_code, created_at FROM webhook_deliveries WHERE app_id = '<app-id>' ORDER BY created_at DESC LIMIT 1"
   ```
   `outcome` must be `ok` — the ok row records the webhook ACCEPTED
   (classification, written before the enqueue); the review outcome
   follows via the queue. A failed enqueue leaves this ok row until
   GitHub's retry re-records a fresh one — that retry's row is the
   authoritative delivery.

### 5. Rollback (multi-App)

Rollback is `wrangler versions deploy --env production --config wrangler.local.jsonc <version-id>@100%`
(see ### Rollback (production) above) — it re-points production at an
already-uploaded version and leaves the container image at whatever the last
`wrangler deploy` pushed; there is no legacy face to repoint to, and the
per-App webhook URL on GitHub is unchanged. `wrangler rollback --config wrangler.local.jsonc` is acceptable
only as a one-step shortcut for that same version-only re-point when the
target is the immediately previous version and no container image changed;
across a container-affecting release use the explicit version id (or the
re-dispatch door).

- **D1 is forward-only** — never reverse an applied migration on rollback
  ([`migrations/`](../migrations/) is the authoritative chain head). The
  code-only precedent (0002 — new code tolerates the prior schema) covers
  additive migrations; `0024`, `0025` and `0115` rebuilt tables, so code that
  predates them does not run against the live schema and that rollback needs
  the pre-apply snapshot as well (§ D1 migrations, ### Rollback (production)).
  The `0023` removal tombstones stay safe on a code rollback: a version
  predating `removed_logins` simply ignores the table.
- **Secrets untouched** — rollback does not remove
  `DASHBOARD_ENCRYPTION_KEY`; rotate it explicitly when the rollback is
  security-motivated. A registered App's encrypted credentials stay valid
  across a Worker rollback (the key is unchanged).

### 6. Sign-in is open; a removal record is the only deny

There is **no deployment allowlist** and no deploy-time variable to configure.
Any GitHub login that completes the OAuth callback gets a `users` row
with `role = 'member'` (`signInDashboardUser`, `src/dashboard/users.ts`), and
sign-in **joins nobody to a workspace**: a login with no membership lands on
the shell's **Create a workspace** form, which mints
`POST /dashboard/api/workspaces` — the creator becomes that workspace's `owner`
in one transaction. From then on authority is workspace-scoped: an `owner` or
`admin` invites people from the workspace Members page, and the last `owner`
can be neither removed nor demoted.

The one refusal is a **recorded removal**. A deployment-operator removal on the
admin console's **Users** page (`DELETE /_internal_admin/api/users/:login`,
`removeUserRoute` in `src/admin/index.ts`) runs one `db.batch()` that deletes
the `users` row, writes a tombstone into `removed_logins` (migration `0023`,
`removed_by` = the acting operator), appends one `platform_audit_events` row
(`action = 'user.removed'`), and removes the user's workspace memberships and
legacy `installation_repo_claims` rows. It refuses removing oneself (`400
self_removal_forbidden`), refuses an unknown login (`404 user_not_found`), and
refuses a sole live-workspace owner (`409 user_removal_refused`) with zero
writes. Sign-in consults the tombstone and denies with the 403 removal page
and **zero** Set-Cookie. Only a deliberate re-admission (`createUser`, which
clears the record) lets the login back in — the record survives every later
deploy. The admission `INSERT` carries the same check at the write boundary
(`WHERE NOT EXISTS (removal record)`), so a sign-in already in flight when the
removal lands is denied instead of resurrecting the login.

**Leaving a workspace is not that.** Removing someone from a workspace deletes
only their `workspace_members` row: the `users` row, the invites they created
and their GitHub login all survive, so they can still sign in, be invited into
another workspace, or create their own. Workspace membership is a container
relationship, not the identity itself.

Operationally that means:

- **No sign-in-specific Actions variable, `--var` or admission gate.** The
  deploy pipeline's variables and gates serve deployment shape, data
  attribution, encryption-key usability and image inputs — never sign-in
  admission (`env.production.vars` carries the four deployment plain vars; §
  `env.production.vars` is the plain-var roster). A self-hosted copy deploys
  with the rendered `wrangler.local.jsonc` (`wrangler deploy --config
  wrangler.local.jsonc`); this repo's staging manual path passes `wrangler
  deploy --config wrangler.local.jsonc --var "DEPLOYMENT_MODE:saas"` (§
  Deployment mode).
- **Production D1 starts empty and that is fine**: the first person to sign in
  creates the first workspace. There is no self-promotion to admin and no
  first-login fallback arming to protect against.
- **No plain var carries review behaviour.** `wrangler.jsonc` declares no
  `keep_vars`, and `env.production` cannot declare one anyway (rejected inside
  an environment block), so a plaintext var hand-set on either Worker — from
  the dashboard or a one-off `wrangler deploy --var` — is gone after the next
  deploy. That costs nothing: the only plain vars the Worker reads are the four
  declared in `wrangler.jsonc` (`DEPLOYMENT_MODE`, `BILLING_LIVEMODE`,
  `REVIEW_INPUT_ACCOUNT_ID`, `REVIEW_INPUT_BUCKET_NAME`) plus
  `PLATFORM_OPERATORS`, and both workflows supply all five on every deploy
  (§ `env.production.vars` is the plain-var roster). Review
  control is D1 rows — the target's effective depth (with the operator default
  `review.level.default`), the target's effective pause and trigger mode, the
  target's effective Check gate, `review_bots.sandbox_image_id`, the
  `review_global` server flag, and the platform scheduling keys (system cap,
  workspace default, multi-push strategy, rapid-push debounce) — so no
  deploy-time variable changes how a review runs
  (`docs/runtime-configuration.md`).

## Rollback

> **Staging environment** — the commands below target the staging Worker
> `mstar-inspector` and the staging database (`mstar-inspector-db`);
> production rollback is `### Rollback (production)`. The production **D1**
> restore path is an accepted limitation there: the section names the bookmark
> an operator must capture before a risky deploy and points at Cloudflare's
> official Time Travel procedure, but it publishes no production restore
> command verified against that database.
>
> Rollback is a **manual human action** — the Deploy workflow never rolls
> back automatically. A failed deploy stops red; the operator investigates
> and, if needed, rolls back by hand.

- Worker code/config: redeploy the previous version — `wrangler rollback --config wrangler.local.jsonc`
  (or check out the previous commit and `wrangler deploy --config wrangler.local.jsonc`). Rollback restores
  Worker code + cron triggers + consumer config; the container image follows
  the checked-out Dockerfile.
- D1 migrations are **forward-only**: never reverse a migration on rollback.
  The 0002 code-only precedent (new code tolerates the prior schema; roll back
  code only) holds for additive migrations. Because migrations apply before
  deploy in the automated path, a failed run may have already applied them —
  and `0024`/`0025` rebuilt the pre-split provider tables (now
  `bot_provider_keys`, `bot_custom_providers`, `bot_custom_provider_keys` and
  `bot_provider_models`), so the current code needs the `key_id` columns that
  the pre-`0024` schema lacks. Reverting to pre-`0024` code therefore requires
  restoring the pre-apply snapshot **as well as** reverting the code; the
  schema is never reversed by hand.
  ```bash
  # Revert the code first (Worker rollback above), then restore the database
  # to the pre-apply snapshot recorded in § D1 migrations. Destructive and
  # in-place on a GA backend; prints an undo bookmark before it runs.
  # (The bookmark is the one printed by the staging `time-travel info` step in
  # § D1 migrations. That step also decides this branch: it fails outright on
  # an alpha database, which takes the alpha path below.)
  wrangler d1 time-travel restore mstar-inspector-db --config wrangler.local.jsonc --bookmark=<pre-apply-bookmark>
  ```
  The bookmark is valid for 30 days after the apply and is the only restore
  point for these migrations — without it, a pre-`0024` rollback is a
  credential-loss event for every Bot (the promoted rows are unreadable to the
  old code: three-segment AAD + real `key_id`).
- **Legacy `alpha` backend — or an UNKNOWN backend (fail closed).** A
  confirmed `alpha` database has no Time Travel, so the pre-apply snapshot is
  the § D1 migrations **export file** instead of a bookmark. An UNKNOWN
  result from step 1a (auth, network or unparseable failure) says nothing
  about Time Travel support: resolve it before choosing a restore path, and
  use the export file as the interim restore point — it is valid on both
  backends. Restore by importing it into a NEW database, repointing the D1
  binding at it and redeploying the pre-`0024` code — an alpha database
  cannot be restored in place, and the rebuilt credential tables are what
  make this migration the one place where the distinction matters.
  ```bash
  wrangler d1 create mstar-inspector-db-restored
  wrangler d1 execute mstar-inspector-db-restored --remote --config wrangler.local.jsonc --file=pre-0025-snapshot.sql
  ```
- Secrets/vars are untouched by rollback — rotate explicitly when the
  rollback is security-motivated.
- A version predating R2 review-input storage is **not** a lossless rollback target once a pointer-backed
  attempt exists (§ R2 review-input bucket): use an R2-aware version or a forward fix, or drain and
  verify first.

## Network egress (architect verdict AL-4 — FINAL)

### Verified control surface (flag-gated egress lockdown)

A real egress control surface exists and is verified: the Sandbox SDK 1.0
DO Container API (`this.ctx.container`,
`developers.cloudflare.com/containers/api/durable-object-container/`) exposes
the outbound face — `interceptOutboundHttp(addr, binding)` /
`interceptAllOutboundHttp(binding)` (deny-by-default once wired), plus
`enableInternet` on `container.start()` (0.12's
`allowedHosts`/`deniedHosts`/`interceptHttps` superclass fields are gone with
the SDK's `Container` class). Enforcement lives in the runtime's
container-proxy fetch chain. Evidence: iteration spec m3-production-grade
§1.3 + §4 AL-4.

With `platform.llm_proxy_enabled` ON (the default stays `false`),
`SandboxV1.provision` starts the container with `enableInternet: false` and
registers `interceptOutboundHttps` handlers BEFORE `start()`:
`llm-proxy.internal` → `LlmProxyGateway`, `github.com` /
`api.github.com` → `EgressPassThroughGateway`, and — when
`REVIEW_INPUT_ACCOUNT_ID` is configured — a scoped
`<REVIEW_INPUT_ACCOUNT_ID>.r2.cloudflarestorage.com` →
`EgressPassThroughGateway` rule restricted to `GET` requests under the
configured bucket's `review-input/`, `review-input-manifests/`, and
`review-input-chunks/` prefixes (failing closed before `start()` when a
configured `REVIEW_INPUT_ACCOUNT_ID` or `REVIEW_INPUT_BUCKET_NAME` is malformed,
or when `REVIEW_INPUT_ACCOUNT_ID` is set while `REVIEW_INPUT_BUCKET_NAME` is
missing/blank; when `REVIEW_INPUT_ACCOUNT_ID` is unset/blank, no R2 rule is
registered and `container.start()` proceeds, while signing fails closed later
if a presigned R2 URL is requested). The pass-through gateway accepts only `https:` requests whose exact
hostname matches its configured host (no userinfo, no custom port), enforces
any method and bucket-prefix scope plus env cross-checks for the R2 origin,
forwards allowed requests with `redirect: "manual"`, and never rewrites or
injects credentials or opens any other host. With the flag on, the Worker
injects the Cloudflare container CA path into review exec environments so TLS
to the intercepted hosts verifies: the runner receives `NODE_EXTRA_CA_CERTS`,
`GIT_SSL_CAINFO` and `SSL_CERT_FILE`, git clone/fetch receives `GIT_SSL_CAINFO`,
and gh receives `SSL_CERT_FILE`; those CA path values are passthrough env names
and never enter the sealed gate secret set.

With the flag OFF, `enableInternet: true`, zero intercepts and the existing
env output are unchanged.

Reasons the lockdown stays flag-gated (AL-4):

- The host inventory has no SSOT in this repo: the built-in provider allowlist
  is a single product id (`PROVIDER_IDS_BUILTIN` = `opencode`, whose runner
  runtime id is `opencode-zen`), while the provider hosts a review actually
  reaches resolve in omp's runtime registry (outside this repo, from the
  generated provider catalog plus per-Bot custom declarations). There is no
  fixed built-in host count and no 19-entry `PROVIDERS` list; `ark` is neither
  a builtin nor declared in `src/contracts/sandbox-images.ts`.
- Per-Bot BYOK keeps the provider set open — the host set is a product
  surface, not a constant.
- A missing host fails CLOSED (review failure → retry → DLQ) — a worse
  failure mode than the documented status quo.
- The 1.0 outbound-rule API's TLS/CA interception behavior on this base image
  is unverified (0.12's `interceptHttps` counterpart is gone; the 1.0
  `interceptOutboundHttps` face is only wired behind the flag and awaits
  staging verification).

Activation prerequisite (Roadmap next): provider-host SSOT + staging
verification. Until then the flag-off boundary below is the contract.

### De-facto allowlist (flag-off boundary)

- **Build time only:** package installs and downloads — base image, Bun/gh
  tarballs, the harness clone (all from github.com), `bun install` — happen
  at image BUILD time, never at container runtime.
- **Container runtime egress:**
  - `github.com` / `api.github.com` — git clone/fetch of the PR head (token
    via scoped extraheader exec env) and gh CLI. With the flag on these are
    the two pass-through intercept hosts.
  - Provider API hosts by active provider config — the builtin allowlist is
    `PROVIDER_IDS_BUILTIN` (`opencode`, runner id `opencode-zen`); retired
    builtin ids such as `openai`, `anthropic`, `gemini`, `groq` and
    `openrouter` keep resolving through `LEGACY_BUILTIN_RUNTIME_IDS` (ids with
    no runtime target, such as `ark` and `cursor`, are absent). Other providers
    are per-Bot custom declarations; the generated provider catalog
    (`src/contracts/provider-catalog.generated.ts`, from the pinned omp
    `19.9.0` snapshot plus the models.dev snapshot) supplies metadata/prefill
    only. The runtime resolves each provider's host outside this repo and
    synthesizes it into every per-review `models.yml` (no baked in-image
    file). With the flag on these hosts are reached through the
    `llm-proxy.internal` intercept instead.
- **Runner tool whitelist:** the in-image review session restricts agent
  tools to read-only `read` / `grep` / `glob`
  (`packages/runner/src/runtime-omp.ts` `REVIEW_TOOL_NAMES`) — no write/exec tool
  inside the review session.
- **Worker-side egress** (outside the container, for completeness):
  `api.github.com` via Octokit (token mint, comment posting) and the optional
  `ALERT_WEBHOOK_URL` host (cron sweep alert POST).

## Image rebuild gate (CI)

`wrangler` hashes `sandbox-image/Dockerfile` alone — not the sources the
Dockerfile copies in — so a change to those sources can deploy the Worker while
the container keeps the previous build, silently. `scripts/check-image-inputs.ts`
turns that mismatch into a failing check: the Dockerfile records a fingerprint of
its own inputs in one `# image-inputs: <hex>` line, and the gate fails whenever
that recorded value differs from what the tree hashes to.

The input path families it covers — the gate's path vocabulary:

- `packages/runner/src/**`
- `packages/shared/src/**`
- `packages/runner/package.json`
- `packages/runner/bun.lock`
- `packages/runner/verify-synthesis.sh`
- `sandbox-image/**`
- `.dockerignore` — it decides which of these sources reach the build context

`wrangler.jsonc` is deliberately not a family: the gate compares its container
block by value instead — each container's `name` and its `images` entry, with
that entry's `dockerfile` and `build_context` — between the base and head
revisions, so a repointed build context or Dockerfile fails without a marker
while a vars, queue, route or observability edit does not force a rebuild.

`scripts/check-image-inputs.test.ts` proves the list is complete against the
image itself: every `COPY <src>` source in `sandbox-image/Dockerfile` must be
matched by one of the patterns, so a new copied path that is not declared fails
the test rather than silently escaping the gate.

The fingerprint is SHA-256 over the sorted, repo-relative paths and contents of
every input file (newline-normalized, enumerated from `git ls-files` so ignored
trees never enter it) plus the serialized container block. It deliberately
excludes the Dockerfile itself: the line that records the value lives in that
file, so covering it would invalidate the value on every write. Nothing
machine-specific enters the hash — no absolute path, mtime or platform fact — so
the same tree hashes the same in CI and on a laptop, which is what makes a
committed value meaningful. `--write` recomputes it and rewrites the line, and
that is the whole repair:

```bash
bun scripts/check-image-inputs.ts --base origin/main --write
```

A commit that touches no image input leaves the line alone and passes. The
verdict is the fingerprint alone: `--base` is not part of it. That revision only
supplies the failure MESSAGE — the families that moved since it — so an
unresolvable base (the force-push case below) costs the list, never the verdict.
The Dockerfile path is not written into the script: the gate reads
`containers[].images.sandbox.dockerfile` from `wrangler.jsonc` (`--config`
overrides the file), so it diffs exactly the file a deploy hashes. The gate
reads git output plus the two revisions of that config — it never builds the
image — and an unreadable diff, config or container block fails the run rather
than passing unverified. A config that is absent at the base revision is not a
truncated checkout: its containers block is new in this diff, so the tree's hash
moves (or, before the first recording, the line is absent and the gate fails
with the repair command).

**Pull requests and pushes.** The `Image rebuild gate` step in
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) diffs a pull request
against `github.event.pull_request.base.sha` and a push (CI runs on `main`)
against `github.event.before`, the ref's previous tip; the job checkout
therefore carries `fetch-depth: 0`. A branch's first push reports the all-zeros
sha, which has nothing to diff against — the step skips that case and exits
successfully rather than failing on a diff it cannot compute.

The `deploy` job in
[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) runs the same
gate again, after `Setup Bun` and before `Install dependencies` and every
version-creating step, so a push that lands between the CI run and the deploy
cannot ship the Worker against the previous image. It has no
`pull_request` trigger: a push diffs `github.event.before` (the all-zeros
first push is the same printed skip), and a `workflow_dispatch` has no previous
tip — the push that landed that SHA already ran the gate in CI — so the step
prints a skip naming the trigger instead of failing. A dispatch that passes its
`base_sha` input runs the gate against that commit instead of skipping it.

**When the base is gone.** A force-push orphans the previous tip: the depth-0
checkout fetched only what the new ref points at. The script resolves a usable
base rather than blaming the config — the named commit, the same commit fetched
from `origin`, or the merge base with the target branch (where the rewritten
history actually diverged) — emits a `::warning::` naming what it used, and
still evaluates the diff. Only when none of those resolves does it fail closed,
with `::error::image-gate-base-unreachable` naming the unreachable commit and
the `--base` recovery; pass the deploy dispatch's `base_sha` then. The failure
output names the input families the diff actually touched and the `--write`
command that repairs the line; the surrounding explanation is the one in
[`AGENTS.md`](../AGENTS.md) § Sandbox image rebuild.

The same gate runs locally against any base rev:

```bash
bun scripts/check-image-inputs.ts --base origin/main
```

## Provider catalog refresh (scheduled)

The provider catalog — the `src/contracts/provider-catalog.generated.ts` /
`provider-model-limits.generated.ts` pair an App's model chain resolves
against — is refreshed by
[`.github/workflows/refresh-catalog.yml`](../.github/workflows/refresh-catalog.yml),
daily at **04:17 UTC** (plus a manual `workflow_dispatch`).

It re-fetches `https://models.dev/api.json` through
`scripts/provider-catalog/fetch-models-dev.ts` (writing the trimmed snapshot into
`scripts/provider-catalog/inputs/`; the directory's ownership contract is
[`scripts/provider-catalog/README.md`](../scripts/provider-catalog/README.md)),
regenerates both contracts
with `bun run provider:catalog`, and moves the omp SDK / harness-engine pins
first when npm publishes a newer release — a refresh that skipped the SDK bump
would validate the catalog against a registry the image no longer ships. The
workflow keeps **one** snapshot in git: an unchanged upstream leaves the
committed `models.dev-<date>.json` (and its date) alone, so a no-op night opens
no branch and no pull request at all.

A night that does change something lands on the fixed branch
**`chore/catalog-refresh`** and opens **one** pull request; a later run pushes
to the same branch and updates that PR in place instead of opening a second.
The body lists what the regeneration **removed** — every provider that
disappeared and every model id dropped from a provider that survived — because
that is the failure that bites: a chain still naming a vanished id fails at
request time, not at save time. It also states whether the pins moved.

**Green is the only path to a PR.** Typecheck and the full test suite run
*before* anything is published; any failure aborts the run with no commit, no
push and no PR create or update. The signal is the failed run on the Actions
page — which is the right one, because nothing reached a reviewer: a channel that
periodically publishes red PRs teaches everyone to ignore the red, and the one
time it matters nobody looks. An already-open PR is left untouched by a red run,
so yesterday's green result stands until new data passes. The gate also refuses a
run whose test log records failures even when the step's exit status was lost to
a shell pipeline. There is no auto-merge, and the workflow never pushes to
`main`.

## Image pins and digest record

The image's versioned build inputs — base digest, sandbox-shim tag plus digest,
Bun (image tag plus digest), mstar-harness tag/ref, and the CLI pin — are declared
once in `OMP_SANDBOX_IMAGE_PINS` (`src/contracts/sandbox-images.ts`). That
declaration is the single live copy; the Dockerfile's unavoidable literals are
hand-synced to it (the image builds with no build args and no env, so the
Dockerfile cannot read the module), and `REVIEW_SKILL_VERSION` derives from the
same source.

`gh` is the one exception and is NOT declared there: it installs from GitHub's apt
pool unpinned, because an old release is not guaranteed to stay reachable. The
resolved version is written into the image at `/etc/mstar-image-versions`, so a
running executor can be asked what it ships even though the Dockerfile hash
cannot distinguish two builds.

Historical bumps, superseding chain, and digest provenance (records, not live
values): mstar-harness **4.2.2** (2026-11-05, ref
`98504a71dcf09cfb551847b85e81d33e682e0bd9`, superseding the 4.2.0 pin; omp SDK
18.13.3 unchanged, engine `^4.2.2` resolved to 4.2.2);
mstar-harness **4.2.0** (2026-11-04, ref
`dac1c781bad900f938d7a752222b9f139dc42222`, superseding the 4.1.6 pin; omp SDK
18.13.3 unchanged, engine `^4.2.0` resolved to 4.2.0);
mstar-harness **4.1.6** (2026-11-03, ref
`c5937bc2b0117cbdad7d0461d37338faefa98bca`, superseding the 4.1.2 pin; omp SDK
18.13.3 unchanged, engine `^4.1.6` resolved to 4.1.6);
mstar-harness **4.1.2** (2026-10-30, ref
`582428520edca3812aca25028013bf636eece8d6`, superseding the 4.0.7 pin; omp SDK
18.13.3, engine `^4.1.2` resolved to 4.1.2);
mstar-harness **4.0.7** (2026-10-24, ref
`db013c73255f3af1e166d15ae7c3514dc200da6b`, superseding the 4.0.4 pin;
omp SDK 18.12.3 unchanged, engine `^4.0.7` resolved to 4.0.7);
mstar-harness **4.0.4** (2026-10-20, ref `d58005df`, superseding the 4.0.2 pin, which
superseded the 4.0.0 pin; omp SDK 18.12.3, engine `^4.0.4` resolved to 4.0.4);
mstar-harness **4.0.0** (2026-10-15, superseding the 3.11.2 pin,
which superseded the 3.10.2 pin);
the `mstar` CLI (`@mstar-harness/cli`) preinstall is the container-level
mechanism, carried forward at the exact pin. The CLI preinstall is
container-level only (`container exec` resolves the `mstar` shim): review
sessions stay restricted to the read-only `read` / `grep` / `glob` whitelist
(Runner tool whitelist above), so the
review-session model cannot invoke the CLI today — a sanctioned session
toolcall path is a tracked follow-up, not a shipped mechanism. Bun / gh pins
carried forward unchanged; the base image moved with the Sandbox SDK 1.0
migration (the SDK no longer ships a runtime base — controlled Debian base +
the 1.0.0 `sandbox-shim`, digest-pinned to
`sha256:5bc187…ac06` — the digest moves only together with the
`@cloudflare/sandbox` version, never on its own).

Finding carry at the 4.0.4 pin (the omp 18.12.3 / harness 4.0.4 cohort
above): the harness can hold exactly one review artifact unchanged — the
validated `mstar.review/v1` envelope, written through `persist` by
`scripts/mstar-export-review.ts` (default `FsStore` under the resolved harness
root; `--store <module>` for a custom store). The issue store is not a finding
sink: its severity enum and mandatory synthesized fields do not map onto
review findings, and the publication journal, leases, recurrence queries, and
dashboard reads stay in D1. No finding-store migration is planned.

**There is NO in-image default model selector.** The App's `modelChain` is
the only chain source (AL-24-5 zero global fallback): a chain-less App is
fail-closed by the consumer, and a manual in-image runner call must pass
`OMP_REVIEW_MODEL` — the runner throws rather than inventing a provider. The
sandbox image declares no provider and no model
(`src/contracts/sandbox-images.ts` is build inputs only); a built-in provider
resolves from the omp SDK catalog, a custom one from the App's declaration.
On the production path the Worker never records NULL (the column stays
nullable for historical rows, AL-24-4).

Upgrade step (the image no longer declares the `ark-plan` provider): an App
whose model chain still reads `ark-plan/…` fails with "the ark-plan provider
was removed — point the chain at a provider the runtime serves". Rewrite the
default chain and every per-role selector through the settings face so each
prefix names a provider the runtime can resolve: a builtin or legacy-builtin
provider the runtime serves (e.g. `opencode`, or a retired builtin id such as
`openai`/`anthropic` that still resolves through
`LEGACY_BUILTIN_RUNTIME_IDS`) with that provider's key configured on the Bot,
or a custom provider declaration (the template catalog in
`src/contracts/provider-catalog.generated.ts` is metadata/prefill only and
materializes as a custom provider at save time). The retired prefix has no
runtime provider block, and its old `ark` id alone does not resolve either —
`ark` was retired from the builtin allowlist and has no runtime target in
`LEGACY_BUILTIN_RUNTIME_IDS`. Verified-model evidence written under the alias
still reads back under `ark`, so that Bot's settings list does not empty. No
SQL is required.

Deployed image record (DOCS-01 baseline):

> The live image digest is **operational state**, not documentation — the
> Deploy workflow records it in the **run summary** (`$GITHUB_STEP_SUMMARY`:
> digest + Worker version + Actions run link) after every successful deploy,
> and uploads per-run evidence (deploy.log / version_id.txt /
> image_digest.txt) as the `deploy-evidence` Actions artifact. The GitHub
> **Environments → staging** page shows the deployment history (commit,
> actor, timestamp). The digest is the container reference the deploying
> `wrangler deploy` printed, recorded in its bare `sha256:<hex>` form (the
> account-scoped `registry.cloudflare.com/…@sha256:` line stays in that run's
> `deploy.log`) — `wrangler containers list --json` does **not**
> carry it for the 1.0 `durable_object` app (the record reports
> `"image": ""`; only the orphaned default-policy `mstar-inspector-sandbox`
> app still shows a reference), which is why no side-by-side live compare is
> possible: the run summary is the deploy-time baseline for the DOCS-01
> drift check — diff the new run's digest against it after any deploy.
> Historical record (2026-08-31 manual deploy):
> digest `sha256:09724a204ef38dab02b88a6537bdd3f051997ac144f0aeff7d5901d9d75aa57d`,
> Worker version `62c18d0a`.

## Ops config

`docs/runtime-configuration.md` is the inventory of every non-secret runtime
parameter — its layer (system / workspace / target / bot / deploy-time), where
it is stored, and the value an absent row reads as — plus the secrets that stay
on the secret store. The sections below describe how the review-related ones
behave.

### Review triggers (per target)

Each repository target chooses when its reviews auto-start. The effective
`review_trigger_mode` is `review_targets.review_trigger_mode` when bit 1
(`trigger_mode`) of its 6-bit `review_config_override_mask` is set, and
`workspaces.default_review_trigger_mode` when that bit is clear (`0057` moved
the column off the bot; `0067` added the workspace default; `0159`/`0160`
introduced the mask). Set it on the repository's review settings
(`POST /<workspaceRef>/api/targets/:targetId`) or on the workspace defaults
(`POST /<workspaceRef>/api/targets/defaults`). The auto face only considers
`opened`, `synchronize`, `reopened`, and `ready_for_review`:

- `every_push` (default) — all four of those actions (a bot-authored PR is
  governed by the workspace bot-PR policy below).
- `open` — `opened` and `ready_for_review`. Pushes (`synchronize`) and
  `reopened` do not auto-trigger.
- `manual` — never auto-reviews.

Bot-authored PRs are classified against the workspace's bot-PR policy
(migration `0178`, read live alongside target settings):

- `ignore` (default when the columns are NULL or unreadable) — every
  `[bot]`-authored PR is skipped.
- `allow_list` — only external `[bot]` logins on the workspace allowlist (up to
  50 entries) are admitted.
- `all` — all external bot PRs are admitted.

In every mode this App's own bot login (`<appSlug>[bot]`) is always excluded
(anti-self-loop; `reason: self_app_bot_author`), and an unsynced App slug fails
closed under `allow_list` or `all` (`reason: self_app_slug_unsynced`). Bot
senders are always ignored on comments. The policy applies to both PR
auto-triggers and human-authored bot-mention comment triggers on bot-opened
PRs. A delivery whose payload carries no PR author login is also skipped (fail
closed; `reason: missing_author`), and an ignore logs `reason: bot_author`;
grep those labels when a review does not start.

In every mode, a PR comment that @mentions the App's bot — `@<slug>` or
the canonical `@<slug>[bot]`, matched as a standalone token —
(re-)starts a review when the commenter is the PR author or the
repository owner (bot-sender comments are ignored; anyone else gets a
structured warn). The effective target pause (`review_enabled`) gates that
target, `github_apps.review_enabled = 0` still pauses the App, and the server
flag `review_global` closes the enqueue face for every App (absent row =
enabled). In `saas` the
console's flags page (`/_internal_admin`) sets `review_global`; `self-hosted`
mounts no admin console, so the operator writes the `server_flags` row for
`review_global` directly (the `INSERT … ON CONFLICT` in § Secrets and vars
inventory). Neither deletes queued work — a flag turned off stops
new enqueues, not in-flight ones.
Operator note: the structured-log `event` label for comment-triggered
reviews retires `review_command` → `issue_comment`; operator-saved log
filters keyed on the old label stop matching after deploy.
Contract:
[`docs/specs/feature/review-trigger-policy.md`](./specs/feature/review-trigger-policy.md)
(§2.1 classification matrix, §3 mention grammar).

### Review depth (per target, with an operator default)

Each repository target chooses how thoroughly its reviews run. The effective
level is `review_targets.review_level` when bit 2 (`review_level`) of the 6-bit
`review_config_override_mask` is set, and `workspaces.default_review_level`
when that bit is clear. Both columns can be null to follow the operator
default. `0047` added the vocabulary on the old App row; `0057` moved the
column onto the target; `0159`/`0160` added the override mask.

| Stored | Tenant label | What the consumer runs |
|---|---|---|
| `quick` | Quick | Bun fan-out, one seat; 480 s runner budget |
| `default` | Standard | Bun fan-out, two seats; 600 s runner budget |
| `deep` | Deep | one parent session (no seat split); 646 s runner budget |
| `NULL` | Follow operator default | the operator default below |

The consumer resolves the tier from `readEffectiveTargetSettings` before
admission: a null effective level falls back to the `review_runtime_settings`
row `review.level.default`, whose own absent-row value is `default`. The
resolved tier rides the `guard-held` outcome, so the retry path never re-reads
it. A stored value off the `REVIEW_LEVELS` vocabulary is treated as absent,
never a throw — a review must still run. The enqueue-time bot picker calls
`readEffectiveTargetSettings` too, so it resolves the target's effective level
(its own `review_level` when mask bit 2 is set, otherwise
`workspaces.default_review_level`) and falls through to
`review.level.default` only when that effective level is null.

The operator default sits on the `/_internal_admin` runtime page, on the same
call as the caps: `PATCH /_internal_admin/api/runtime` with
`{"reviewLevel": {"value": "quick" | "default" | "deep"}}` (one save writes one
parameter). The body takes the same `reviewLevel` group the GET reports, so the
read result is a valid save body. It applies only where the effective level is
null.

The tier decides two bounds: the runner budget and the guard TTL are derived
in `src/review-budget.ts` — `runnerTimeoutMs` (480 s / 600 s / 646 s) and
`reviewGuardTtlSeconds` (2412 s / 2532 s / 2578 s) — while the cap-only retry
schedule `capRetryDelaysSeconds` (`CAP_RETRY_DELAYS_SECONDS`: 15 s → 30 s →
60 s → 120 s → 240 s, the same five rungs for every level) lives in
`src/pipeline/consumer.ts`. The review's Check is bounded separately:
`CHECK_WINDOW_MS` (the round budget,
900,000 ms) is both the execution window and the attempt lease, measured from
each claim's or adoption's own begin instant rather than from one invocation,
so a claim may outlive the invocation that opened it. None of it is a
deploy-time var: a change applies to the next message with no redeploy, so one
deployment can run two targets at two depths.

### Check gate, and the retired owner allowlist

The Check floor and the passing verdicts are the target's effective
`check_min_score` and `check_pass_verdicts`. A target inherits the workspace
floor `workspaces.check_min_score` (migration `0049`; NULL reads as 80) when
mask bit 4 (`check_min_score`) is clear, and uses its own column (DDL default
still the historical 80 from the move in `0057`) when the bit is set. The
verdicts follow bit 8 (`check_pass_verdicts`) the same way: a clear bit reads
`workspaces.default_check_pass_verdicts` (default `["ship it"]`).

`0057` moved `allowlist_enabled` and the owner list onto the target.
`0067_repo_target_identity.sql` dropped `allowlist_enabled` and
`target_owner_allowlist` and did not copy the rows. There is no owner
allowlist to enable, and a delivery is not refused for an owner login (the
workspace bot-PR policy above is the only author-based admission rule).

`github_apps.github_visibility` remains a UI hint. The metadata refresh probes
`GET https://api.github.com/apps/{slug}` with no credentials: `200` stores
`public`, `404` stores `private`, and any other answer keeps the stored value.
NULL reads as `unknown`. The cache never gates admission.

### Queue consumer concurrency — deploy-time ceiling and runtime caps

Two different numbers bound the consumer, and they are owned in two different
places. Keep them apart when reasoning about throughput:

| Bound | Where it lives | Value | What it means |
|---|---|---|---|
| Deploy-time **ceiling** | `wrangler.jsonc → queues.consumers[…].max_concurrency` (top level **and** `env.production`) | `250` | The most queue messages the platform may run at once. Ships with the Worker; changing it is a deploy. |
| Runtime **caps** | D1 — `review_runtime_settings` platform keys (`review.concurrency.system`, `review.concurrency.workspace_default`) | system `256`, workspace default `32` | The business quota: `min(system, workspace_default)`, one platform default for every workspace. Read per message; changing it needs no deploy (see § Review scheduling runtime). |
| Per-PR **lock** | `review_inflight` primary key | 1 | One review per PR, always. |

The contract the deployment ships is therefore **per-PR serial, cross-PR
parallel**: two different PRs may review in two different containers at the
same time, while two messages for the same PR never enter a sandbox
concurrently — the second is refused at admission and retried on the
guard-held delay schedule.

Why the ceiling is explicit rather than unset: an UNSET `max_concurrency`
makes the platform scale consumer concurrency by backlog with no bound at
all (wrangler's config schema). Each attempt's unique sandbox id starts its
**own** container under `scheduling_policy: "durable_object"` (the 0.12
`max_instances` cap no longer exists — see the `containers` comment in
`wrangler.jsonc`), so `250` is the widest blast radius the account should ever
accept — it is also Cloudflare Queues' hard limit on concurrent consumer
invocations. The system quota's own maximum is `256`
(`SYSTEM_CONCURRENCY_MAX`), deliberately above the ceiling: a quota above it is
a valid business setting that the platform simply cannot saturate, and the
ceiling still bounds the real blast radius. Remember the platform's 15 min queue-consumer wall-clock
cap still bounds any single deep review — concurrency changes overlap reviews,
it does not lengthen them.

Observation checklist after a concurrency change:

- [ ] Both blocks carry the same ceiling — the `max_concurrency` literal `250`
      and `max_batch_size: 1` at the top level and inside `env.production`.
      A ceiling change moves both literals together AND the `250` and `1` pins in
      `tests/contracts/wrangler-env-parity.test.ts`; the accepted runtime ranges are
      driven through their write predicates in
      `src/dashboard/runtime-config-store.test.ts`.
- [ ] Throughput moved the way the runtime caps predict: raising the D1 caps
      changes the admitted rate on the **next** message; raising only the
      ceiling changes nothing while the caps stay at 256/32.
- [ ] No `pr-held` burst in the logs for a single busy PR except legacy
      no-generation deliveries — a generation-carrying delivery is preempted
      and replaced by the coordinator instead of retried, so a repeat there
      means retries are outrunning the lock, not that the ceiling is low.
- [ ] Container count stays under the account's container limit; the ceiling
      is a hard upper bound on simultaneously live sandboxes.
- [ ] The queue gauge and the 24 h secondary-rate-limit count were observed on
      a deployed environment — `GET /_internal_admin/api/runtime` answered a
      readable `queue` (not `null`) under a real backlog, and the runtime page
      rendered both numbers. NOT yet run: no deployment has exercised
      `REVIEW_QUEUE.metrics()` at this `compatibility_date`, so local evidence
      is the route test with a stubbed `metrics()` only. A `queue: null` here
      is the gauge being unreadable, not an empty queue.

Where the counts are read: a dropped admission has already written one
`review_failures` row (`stage: "pipeline"`, reason in the error prefix), and
the `/_internal_admin` runtime page groups the last 24 hours' rows by reason —
`pr-held` (the PR lock; a generation-carrying delivery takes the row over
instead, so this count is legacy no-generation traffic), `system-cap`,
`workspace-cap` and `error` (a storage fault) — on the same
`GET /_internal_admin/api/runtime` read that reports the
caps, field `admissionDrops24h`. That page is the surface for this signal
because the 15 min cron sweep (§ Cron failure sweep) pages only above the
configured failure threshold.

Two more fields ride that same runtime read, and the same page renders both:

- `queue` — the live gauge, asked as `REVIEW_QUEUE.metrics()` inside the
  runtime handler: `{ backlogCount, backlogBytes, oldestMessageTimestamp }`,
  the oldest stamp ISO-8601 (`null` when nothing is waiting). The page shows
  the backlog depth and how long the oldest message has waited. A missing
  binding, a binding without `metrics()` and a rejected call all answer
  `null`, which the page renders as "not readable": `null` never means an
  empty queue, and a failed gauge read never turns the endpoint into a `500`.
- `githubRateLimited24h` — a count over the same 24 h window of
  `review_failures` rows whose error starts with `GITHUB_RATE_LIMIT_PREFIX`
  (`github-secondary-rate-limit: `). Two writers share it: the consumer tags a
  review rejected by a GitHub secondary limit once at its single catch, before
  redaction, and the degraded comment-delete sweep records one `rate-limit`
  row per non-zero kind. A primary limit (`429`, or a `403` whose
  `x-ratelimit-remaining` is `0` with no secondary signal) is not tagged on the
  review-failure row: the review catch writes the secondary prefix only, so a
  primary rejection stays an ordinary `pipeline` row. The
  `github-primary-rate-limit: ` prefix belongs to the degraded comment-delete
  sweep's `rate-limit` row alone and never counts here. The page renders
  the number, so a secondary rejection is told apart from any other delivery
  failure. The sweep rows are an attribution stage (`rate-limit`), which every
  failure count excludes (§ Cron failure sweep) in exactly the way it excludes
  `recheck` and `usage` rows — a throttled cleanup is not a failed review.
  Paging excludes those three AND `quota`, so this paragraph's "every failure
  count" means the dashboard's counts; the pager drops one more stage than
  they do — except when the window shows `quota` refusals in more than one
  workspace, which is a platform-wide ceiling fault and pages (§ Cron failure
  sweep).

### Review scheduling runtime (runtime configuration)

The queue consumer holds at most `min(system cap, workspace-default cap)` reviews
at once, and never two attempts for the same PR (the per-PR `review_inflight`
row). With both platform keys absent the admission is `min(256, 32) = 32` per
workspace — the delivery ceiling of 250 is only reachable as the aggregate of
at least eight workspaces running at the platform default. Both concurrency keys
and the two multi-push keys are read from D1 on **every** deciding queue message —
no KV, no request cache — so a change applies to the **next** message without a
redeploy; reviews already running keep their slot until their `review_inflight`
row expires.

`docs/runtime-configuration.md` lists these four platform keys, their ranges, the
per-PR lock and every other non-secret parameter; this section states how they
behave.

| Bound | Default and maximum | Stored in | Changed by |
|---|---|---|---|
| System admission | `256` (absent row = default) | `review_runtime_settings`, key `review.concurrency.system` (migration `0040`) | platform operator — admin console `PATCH /_internal_admin/api/runtime` with `{"concurrency": <1..256>}` |
| Workspace default | `32` (absent row = default) | `review_runtime_settings`, key `review.concurrency.workspace_default` | platform operator — admin console `PATCH /_internal_admin/api/runtime` with `{"workspaceConcurrency": {"value": <1..32>}}` |
| Multi-push policy | strategy `preempt` (`preempt` \| `coalesce_wait`); debounce `8000` ms (`0..60000`) | `review_runtime_settings`, keys `review.multi_push.strategy` and `review.multi_push.rapid_push_debounce_ms` | platform operator — admin console `PATCH /_internal_admin/api/runtime` with `{"multiPush": {"strategy": "preempt", "debounceMs": <0..60000>}}` |
| Per PR | 1 | `review_inflight` primary key | never configurable |

- The two concurrency levels have their own ranges: system `1..256`, workspace
  default `1..32`, and admission applies `min(system, workspace_default)` for
  every workspace. The system maximum is the platform-wide quota, not the queue
  ceiling: the deploy-time `max_concurrency` is `250` (Cloudflare Queues' hard
  limit), so a system quota between `251` and `256` is accepted and simply cannot
  be saturated — at most `250` reviews run concurrently.
  `wrangler.jsonc` owns the two `250` literals, and
  `src/dashboard/runtime-config-store.test.ts` drives the accepted ranges
  through the real write predicates.
- The four keys are platform-owned: there is no tenant route, client helper,
  card or fallback. Tenant `GET`/`PUT /api/settings/concurrency`,
  `/api/settings/multi-push` and `/api/settings/check-min-score` are removed;
  `/api/targets/defaults` and `/repos/all?tab=settings` remain the workspace
  default-policy editor, and `/api/settings/review-usage` remains. The workspace
  columns `max_concurrent_reviews`, `multi_push_strategy` and
  `rapid_push_debounce_ms` are retained read/write-dead historical schema
  (migrations `0040`, `0043`, `0162`, `0164`, `0169` and table rebuilds
  reproduce them); nothing reads, writes or copies existing workspace values.
- `GET /_internal_admin/api/runtime` reports `workspaceConcurrency: { value, min:
  1, max: 32, degraded }` and `multiPush: { strategy, debounceMs, strategies:
  ["preempt", "coalesce_wait"], debounceMin: 0, debounceMax: 60000, degraded }`.
  `PATCH` keeps the exactly-one-group rule: wrong group count, wrong JSON type,
  fractional or out-of-range values, or an unknown strategy return `400` before
  any write. The Runtime page renders one workspace-default concurrency card and
  one multi-push card with localized strategy labels, dirty-state single save,
  cancel and validation feedback; the system-cap card is unchanged. The decision
  record is
  [platform scheduling runtime](../.agents/adr/implemented/architecture/2026-12-17-platform-scheduling-runtime.md).
- Every accepted write lands with its `platform_audit_events` row (actor
  included) in one D1 batch; a refused write changes no row and audits nothing.
  Actions are `runtime.concurrency.system.set`,
  `runtime.concurrency.workspace_default.set` and `runtime.multi_push.set`
  (`target_type` `runtime`).
- Each Worker reads **its own** D1, so a cap is set per environment. The system
  quota may exceed the deploy-time queue ceiling (§ Queue consumer concurrency) —
  in that case the platform delivers at most the ceiling.
- A read failure or an untrusted system value answers the conservative cap **1**
  (serial) for both levels and logs ONE `review_concurrency_degraded` warn
  carrying `workspace_id` and `effective`; an invalid workspace-default value
  fails closed to `1` while keeping a readable system cap, with the same warn. An
  invalid multi-push key answers its documented default with a degraded read and
  logs `review_multi_push_degraded`. Absent settings are silent: they take the
  defaults above. The gate degrades to serial, never to unlimited.

### Cron failure sweep (architect verdict AL-6)

- `wrangler.jsonc → triggers.crons: ["*/15 * * * *", "* * * * *"]` (top level
  and `env.production`) — the `*/15` invocation of the `scheduled` handler
  (src/worker/index.ts) runs the sweep (src/worker/sweep.ts), then the
  lifecycle reconciler ([§ Lifecycle recovery](#lifecycle-recovery-7111)),
  then the route reconciler; the `* * * * *` invocation routes by expression to
  the Check recovery reconciler alone ([§ Check recovery](#check-recovery-7112),
  so a released Check attempt is picked up within a minute instead of at the
  next quarter hour). Each stage runs in its own try/catch so none can break
  another. The sweep reads
  `review_failures` ONCE over the configured trailing window, grouped by stage
  (`SELECT stage, COUNT(*) … GROUP BY stage ORDER BY stage`; the per-attempt
  rows written by migration 0010 make this table the sufficient failure
  signal). `failures_24h` is the sum of those rows and the SAME ordered rows
  are the alert payload's `stages`, so the total and its breakdown always
  describe one snapshot — never two independently timed counts. Both, and the
  breach decision of the same sweep, come from ONE predicate
  (`FAILURE_PAGING_WHERE_SQL` in `src/worker/sweep.ts`): a stage is paged when
  it is outside `PAGING_EXCLUDED_STAGES`, plus exactly one conditional
  readmission — `quota` rows count when the same window refuses deliveries in
  more than one workspace (`QUOTA_SPREAD_SQL`) — and `maintenance_deferred` is
  kept out of the total by its own `stage <> MAINTENANCE_DEFERRED_STAGE` term.
  Both lists come from `src/contracts/failure-stages.ts` — no query writes a
  stage literal by hand.
- The paging exclusion is the attribution set plus `quota`. The attribution
  stages (`ATTRIBUTION_EXCLUDED_STAGES`) are rows written for a review that
  kept going — a recheck round that budget-skipped, lost its seat or produced
  an invalid document (`recheck`), a `usage_events` insert that failed while
  the review continued (`usage`), and a degraded comment-delete sweep GitHub
  throttled while the review itself stood (`rate-limit`) — so they never page
  ops. `quota` is a REAL failure the dashboard counts and lists: it marks one
  workspace that spent this month's RP ceiling, a commercial limit rather than
  a platform incident, so a single tenant's exhausted month never pages ops.
  The exclusion is conditional because its premise is: when the same window
  shows `quota` refusals in MORE THAN ONE workspace, the published ceiling
  itself is wrong (a profile with no allowance stops every workspace's shared
  bot), so those rows re-enter the total and can breach the threshold like any
  incident. All of them stay in `review_failures`.
- `maintenance_deferred` is a SECOND, separate exclusion, not part of
  `PAGING_EXCLUDED_STAGES`. The stage is in NEITHER exclusion list in
  `src/contracts/failure-stages.ts`: such a row stays a real stored failure, and
  the sweep's predicate keeps it out of the infrastructure total by its own
  `stage <> MAINTENANCE_DEFERRED_STAGE` term. It never contributes to
  `failures_24h` and never pages on the infrastructure threshold, but it is NOT
  silent: the sweep counts the stage over its own trailing window
  (`MAINTENANCE_DEFERRED_COUNT_SQL`) and, when the count is above zero, owes the
  alert body its own `maintenance_deferred: {count}` key with `due`
  including `"maintenance"` — de-bounced on its own audit action
  `alert.maintenance_deferred`, so neither alert can silence the other.
- The dashboard's own predicates come from the attribution list alone: the
  per-PR failure COUNT and the per-PR failure HISTORY exclude the same three
  stages, so the tab's number and the history under it agree. The pager is the
  only reader that adds `quota`, so extending the paging set never hides a row
  from the dashboard. The stage lists are written once.
- Configure **Recovery reconcilers** at `/_internal_admin/runtime`. The
  operator-only `PATCH /_internal_admin/api/runtime` accepts
  `{ "reconcile": { ... } }` with all **16** integer fields below. Saves and
  the `platform.reconcile.set` audit entry are atomic. Each reconciler reads one
  settings snapshot at the start of its run. Keys use
  `platform.reconcile.lifecycle.*`, `platform.reconcile.check.*` or
  `platform.reconcile.artifacts.*`, with the camel-case API field suffix
  converted to snake case; `docs/runtime-configuration.md` is the key
  inventory.

  | API field | Absent-row default | Accepted range |
  |---|---:|---:|
  | `lifecycleMaxRequests` | 80 | 14–100 |
  | `lifecycleRunBudgetMs` | 45,000 | 7,000–60,000 |
  | `lifecyclePerRequestMs` | 5,000 | 500–15,000 |
  | `lifecycleThreadOperationRequests` | 15 | 9–100 |
  | `lifecyclePublicationLaneMaxRequests` | 40 | 5–100 |
  | `lifecycleSelectLimit` | 10 | 1–100 |
  | `lifecycleMaxAttempts` | 5 | 1–10 |
  | `lifecycleTriggerMaxAttempts` | 2 | 1–10 |
  | `lifecycleTriggerCooldownMs` | 300,000 | 60,000–3,600,000 |
  | `checkMaxRequests` | 100 | 6–100 |
  | `checkRunBudgetMs` | 60,000 | 3,000–60,000 |
  | `checkPerRequestMs` | 5,000 | 500–15,000 |
  | `checkRowMaxRequests` | 6 | 6–100 |
  | `checkSelectLimit` | 25 | 1–100 |
  | `checkMaxAttempts` | 5 | 1–10 |
  | `artifactsOrphanRetentionMs` | 86,400,000 (24 h) | 3,600,000–2,592,000,000 |

  Request minima include cold credential resolution and a single-page remote
  operation: Check adoption/create/fetch/update, publication plan/send, or
  thread/issue captures and resolution. The thread allowance includes its own
  cold credentials when publication work used a different App pair. Pagination
  can require a larger budget.
  Per-request timeouts share the existing 500 ms terminal Check-update floor.
  Run minima allow that floor for each minimum-budget request: 14 × 500 ms
  for lifecycle and 6 × 500 ms for Checks. These are admission floors, not
  latency guarantees; slower responses and pagination can require larger budgets.
  Per-request timeouts must not exceed their run budget. Publication-lane
  plus thread-operation request allowances must not exceed lifecycle total
  requests, leaving room to admit a thread after the publication lane;
  row requests must not exceed Check total requests. A read failure,
  invalid row or invalid relation uses all documented defaults and continues
  recovery. The `ops_lifecycle_reconcile_settings_degraded` /
  `ops_check_reconcile_settings_degraded` warnings distinguish `read_failed`
  from `invalid_rows`; the latter lists only key names, never stored values.
  Retry the read in Admin → Runtime after a read fault. For invalid rows,
  enter and save all settings in the same form. Work that exhausted its
  attempts remains available through the existing operator recovery controls;
  increasing the attempt setting also makes pending due work eligible again.

- Configure **Scheduled failure sweep** at `/_internal_admin/runtime`. A save
  updates the eleven `platform.sweep.*` rows in `review_runtime_settings` and
  applies on the next sweep. The operator-only `PATCH /_internal_admin/api/runtime`
  accepts `{ "sweep": { ... } }` with all **11** integer fields below;
  `docs/runtime-configuration.md` is the key inventory.

  | API field | Absent-row default | Accepted range |
  |---|---:|---:|
  | `failureThreshold` | `QUEUE_MAX_ATTEMPTS + 1` (currently 7); paging requires strictly more failures | 1–10,000 |
  | `windowHours` | 24 | 1–168 |
  | `webhookTimeoutMs` | 3,000 | 100–15,000 |
  | `retentionDays` | 30 | 1–365 |
  | `retentionCap` | 500 delivery deletions per sweep | 1–500 |
  | `inviteLapseCap` | 500 invite expirations per sweep | 1–500 |
  | `pullRequestRetentionDays` | 90; only `closed` / `merged` PR ledger rows are deleted, open PRs never | 1–365 |
  | `pullRequestRetentionCap` | 500 PR ledger deletions per sweep | 1–500 |
  | `inflightPruneCap` | 100 expired `review_inflight` leases purged per sweep | 1–500 |
  | `attemptLogRetentionDays` | 30; age after which terminal `review_attempt_events` rows become eligible for deletion | 1–365 |
  | `gateSecretsRetentionCap` | 500 rows per sweep whose sealed `review_launches.gate_secrets_enc` the sweep may clear | 1–500 |

  The alert retains the wire field `failures_24h` for compatibility; use
  `thresholds.window_hours` to interpret its actual counting interval.
  Webhook delivery and PR ledger deletion pause when the settings read fails
  or any stored value is invalid. After a read failure, retry the read in
  Admin → Runtime to confirm access has recovered; deletion resumes on the
  next successful sweep with valid settings. An invalid row keeps the other
  valid values in effect and uses the default for the invalid field. The admin
  form keeps the valid values filled and marks each invalid field; to restore
  deletion, enter a valid value in every marked field and save.

- Alert transport: structured `ops_sweep_alert` log event
  (`{event, failures_24h, dlq_check: "skipped", thresholds, stages}`) +
  optional POST to `ALERT_WEBHOOK_URL` (JSON body, configurable timeout; a POST failure
  degrades to a warn log, never throws). Absent `ALERT_WEBHOOK_URL` =
  log-only alerting. `stages` is `[{stage, count}, …]` in stage order — the
  exact rows whose counts sum to `failures_24h`, each one a stage an operator
  can act on; the attribution stages and `maintenance_deferred` never appear in
  either value, because not one of them passes the predicate above. `quota`
  appears only when it passed the cross-tenant readmission, i.e. the rows are a
  platform-wide ceiling fault rather than one tenant's month.
- The alert posts at most once per sweep window, and the de-bounce is an AUDIT
  WINDOW, not a latch. Before posting, the sweep reads the newest
  `platform_audit_events` row with action `alert.failure_paging`
  (`SELECT MAX(created_at) …`): while that stamp is inside
  the configured interval, the breach posts nothing (`not_attempted`). After a 2xx
  POST it appends one such row (actor `sweep`, detail
  `{failures_24h, stages}`). No de-bounce state is stored in
  `review_runtime_settings`, so there is no
  edge to close and nothing to clear: nothing is latched, so no stale state can
  suppress an alert. The only thing that suppresses a post is an audit row whose
  stamp falls inside the window — that is what the de-bounce is for, and the
  read does not check that the row records a delivered alert. Treat the ledger
  as append-only, sweep-written data: a row is trusted because the sweep wrote
  it after a 2xx. A hand-edited or clock-ahead stamp is NOT evidence of a
  delivered alert, and the read handles it asymmetrically: while the stamp is
  still ahead of the reader's clock it is treated as no recent alert and does
  not suppress a post, but once wall time passes that stamp it falls inside the
  window and suppresses the next breach for the rest of that window — a webhook
  can be silently missed this way. Repair is manual and local: find the
  offending `alert.failure_paging` row in `platform_audit_events` and delete it,
  or re-stamp its `created_at` to the real delivery time (or to any older time
  outside the window), then let the next breaching sweep page. The price is
  bounded duplication: two sweeps overlapping inside one window may each post
  once, which the contract permits (a duplicate alert is acceptable, a lost one
  is not — the invalid-stamp case above is the one way to lose one). An absent
  sink, a timeout, a fetch throw or a non-2xx records nothing, so the next
  breaching sweep retries. A window read that throws or returns a stamp that is
  not a valid timestamp counts as "no recent alert"
  (`ops_sweep_alert_window_unreadable`) and never suppresses the post; a failed
  audit append is logged (`ops_sweep_alert_audit_failed`) and does not change
  the POST result — at worst it allows one more post next sweep.
- DLQ depth is NOT read (no CF API token surface — `dlq_check: "skipped"`);
  guard-leak cleanup stays out of cron (KV guard TTL is the leak upper
  bound).
- The sweep never INSERTS a `review_failures` row and never writes a `reviews`
  row (AL-6), and no KV guard. Its D1 writes are the paging audit rows above and
  the bounded janitor lanes it already ran (delivery/PR-ledger retention, invite
  lapse, comment-claim recovery), plus exactly two COLUMN stamps on a
  `maintenance_deferred` row it is recovering — `maintenance_replay_last_attempt_at`
  before the attempt and `maintenance_replay_sent_at` once the send resolves. It
  never changes a row it counts into a different failure and never deletes one.
  Its queue writes are the comment-claim lane re-sending an ALREADY stored claim
  payload and the replay lane re-sending one operator-requested recovery —
  recovery of a send that never happened, never a new review. (The composed
  lifecycle-recovery stage below does write its own D1 journal rows and may
  call GitHub, strictly within its own bounds.)

### Review-result signals (Inspector → Cloudflare Queue)

Every terminal review fact is written to `review_signal_outbox` by migration
`0167`'s triggers (a settlement, a settlement dead letter, or a failure row that
belongs to no attempt; architecture note `review-result-monitoring-architecture`
§4.2–§4.4 owns the shapes). The
`*/15 * * * *` sweep then runs ONE bounded sender lane after the comment-claim
outbox, and only while the `REVIEW_SIGNAL_QUEUE` producer binding is present on
the Worker:

- The lane enqueues each due row (at most `outbox_cap`, default 50) as the raw
  `review-result/v1` JSON body (`ReviewSignalBody`) — no wrapper envelope and no
  HTTP token — in `sendBatch` chunks of at most 100 messages. Staging binds
  `review-signal-queue`; production binds `review-signal-queue-production`.
  No field is free text: the body carries the closed enums and shape-checked
  identifiers only, and a row whose values fail those shapes is filed `failed` /
  `invalid-row` instead of enqueued.
- A resolved `sendBatch` is the enqueue acknowledgement: the row moves to `sent`.
  A rejected chunk retries every row in that chunk with bounded exponential
  backoff (`review.signal.retry_ms · 2^(attempts−1)`, capped at six hours) until
  `review.signal.max_attempts`, then the row is filed `failed` / `exhausted`.
  `sent` and `failed` rows are kept: they are the replay source and the audit
  trail. The two environments use distinct queues; the consumer derives the
  environment from the queue name, while `event_id` stays the row's stable
  producer idempotency key.
- The lane is warn-only: a rejected `sendBatch` chunk only takes the backoff
  described above and emits no separate failure log; a pass that cannot complete
  (D1 or an unexpected fault) logs one redacted `review_signal_outbox_failed`
  line and leaves unprocessed rows pending. It never changes `runSweep`'s
  result, a review outcome, or a settlement.
- Absent producer binding = the lane is off and the outbox rows accumulate
  harmlessly. The seven-day backfill uses the same outbox and the same lane; it
  is activated by the `review.signal.backfill_from` / `review.signal.backfill_to`
  runtime settings (Admin → Runtime), not by code.
- **Queue prerequisite and self-hosted deployments.** Create
  `review-signal-queue` (staging) and `review-signal-queue-production`
  (production) before the first deploy that carries the binding. A self-hosted
  deployment that keeps the top-level `REVIEW_SIGNAL_QUEUE` producer entry must
  create its own `review-signal-queue` first, or remove that `queues.producers`
  entry; with the binding absent the lane is a no-op and outbox rows accumulate
  harmlessly.

### Billing failure diagnostics (native Cloudflare logs)

The canonical billing event intake (`POST /api/billing/events`) emits a
redacted **error-level** structured log (`ops_billing_event_intake_failed`)
when the intake answers a `conflict` (409), a `refused` (500), or a storage
fault (500), and the scheduled deferred-billing scan emits
`ops_billing_due_reconcile_failed` at error level when the top-level scan
throws. A row-local apply failure keeps its `billing_deferred_apply_failed`
error log inside the scan without aborting the batch.

- Only a closed failure class (`conflict` / `store_refused` /
  `storage_fault`), the verified source label and a SHA-256 delivery correlation
  reach the log: never the request body, a payload field, a signed header, a
  secret, tenant identity, raw event id, SQL text or driver message. The HTTP
  answers stay unchanged (`409` conflict, generic `500` refusal /
  `billing_unavailable`).
- No outbound HTTP push is made: Cloudflare Observability (`logs.persist`,
  `issues.enabled`) captures the error log natively for external pull
  monitoring.
- `ops_billing_due_reconcile_failed` carries the fixed safe detail
  `"due-event scan failed"` and never throws out of its cron lane; the sibling
  scheduled lanes still run.

### Lifecycle recovery (§7.11.1)

The same `*/15 * * * *` trigger runs a second, independent stage after the
sweep: `reconcileReviewLifecycle` (`src/worker/lifecycle-reconcile.ts`), in its
own try/catch and throw-proof by contract. It completes the finding-lifecycle work from the
private D1 publication journal and **never re-runs a paid review**:

- confirmed publications are applied locally (no GitHub call — works even while
  GitHub is unavailable);
- a due staged publication older than 60s is sent once with its exact prepared
  body, unless a newer round supersedes it;
- an interrupted send is proved read-only by the exact App-owned marker plus
  body digest and then applied; an unprovable send stays `unknown` instead of
  being re-created;
- authorized thread resolutions are retried through the same §7.5
  ownership/HEAD/conversation fences as the inline attempt — a finding's
  *addressed* disposition is never itself a resolve; only a proven-owned thread
  with a confirmed remote `isResolved` counts, and anything weaker stays
  visible as unresolved;
- **platform-fault auto-refund**: a charged SaaS attempt that ends on one of
  the eight closed platform-fault no-deliverable failure codes
  (`AUTO_REFUND_FAILURE_CODES` in `src/contracts/failure-codes.ts`) without a
  durable or still-sendable publication automatically refunds its consumed
  Credits exactly once through `refundPlatformFaultExecution`
  (`src/store/billing-refund.ts`), appending one deterministic non-expiring
  `comp` lot `refund:<executionToken>` and its `grant` entry. Live settlement,
  preemption settlement, route reconciliation and the recovery passes all call
  the same idempotent action; preempted, degraded-published, cleanup-limited
  and already-published attempts are excluded. Contract:
  [`docs/specs/architecture/billing-and-credits.md`](./specs/architecture/billing-and-credits.md)
  § Charging posture for started reviews and § Credit lots, FEFO and expiry,
  and [the auto-refund ADR](../.agents/adr/implemented/architecture/2026-12-31-auto-refund-platform-fault-closed-set.md).

Retries are bounded with backoff; at the cap the row stays visible as a terminal
local-error/unknown and is never deleted (the structured warning carries
App/scope/work ID and reason — no payload, no secret). App-state suspension is
per exact `(app_id, installation_id)` pair; recovery distinguishes the reasons:

- a **disabled** App suspends its pending rows durably (no mutation while
  disabled) and they become eligible again only after **that exact App** is
  re-enabled — each run re-checks the pair, and due rows resume with the same
  IDs under fresh fencing;
- a **missing mapping, deleted App or live identity mismatch** suspends rows
  durably for operator inspection and does **not** resume automatically on
  re-enable: a deleted App can never be re-activated, and recovery only
  proceeds once the operator restores the mapping or corrects the App's
  credentials.

Pause (per-App `review_enabled = 0`) stops new reviews, publications and
line-comment creation.
The bounded exceptions — local apply of already-confirmed publications,
read-only proof discovery, and previously-authorized resolution retries —
continue only for an **otherwise active** exact App; a disabled, deleted,
missing or identity-mismatched App keeps its suspension (frozen policy).
Budgets and the exact selection predicates: `docs/specs/feature/review-lifecycle.md`
§7.11.1.

### Check recovery (§7.11.2)

The `* * * * *` trigger runs one independent stage — `reconcileReviewChecks`
(`src/worker/check-reconcile.ts`), in its own try/catch and throw-proof by
contract — and finishes Check work the inline consumer hook could not complete.
It never re-runs a paid review:

- **Adopt before create.** A run that may already exist is found by exact
  App / `external_id` / SHA (`filter: 'all'`, at most 2 pages), never inferred
  from name or PR association alone. A create is legal only while the attempt
  is `not-sent` — provably never dispatched, including the adapter's pre-send
  refusal — and the App is enabled; once a create may have been sent
  (`sending`/`unknown`) the row is settled by read-only adoption, because
  resetting to `not-sent` would mint a second run for the same head.
- **Conclusions come from persisted proof.** An attempt whose
  `desired = in_progress` expires at its execution deadline and is then
  terminalized from the publication journal (`success` only when the applied
  review meets the target's effective review gate, `failure` for a missed gate or a
  confirmed degraded publication) — `in_progress` is never passed to the
  completion API.
- **Intent before send, observation after validation.** The frozen conclusion is
  persisted before the remote update, and the observed state advances only for a
  response that matches the persisted identity, `completed` status and intended
  conclusion. A late response from an old lease epoch persists nothing.
- **Bounded.** ≤6 requests per row, ≤100 requests per 60s run, ≤5s per request
  (clamped by the remaining run deadline). A budget refusal is pre-dispatch: the
  claim is handed straight back, nothing is mutated, and no attempt is spent.
- **Honest give-up.** At the fifth failure the row is marked `local-error` with
  a `terminal_ms` under the live fence and a structured
  `ops_check_reconcile_gave_up` warning carrying App/scope/work id and reason.
  The row stays visible with its remote id and `external_id` — never dropped,
  never cleared, never reported as remote completion.
- **Operator retry.** The row-scoped retry reopens recovery of the **same
  historical identity** — no new generation, no model replay — and refuses a
  live lease, a newer active generation or a suspended App. It is not
  permission to replay a review.

Pause semantics for this lane mirror the lifecycle lane: a paused App may adopt
read-only and terminalize an already-known run, but a never-sent attempt is
never created while paused. The same-name duplicate-run possibility above
(§ GitHub App permissions) is the visible consequence of RL-12 in this lane.

### Secrets inventory delta

- Review-result signals require **no Worker secret**: the optional
  `REVIEW_SIGNAL_QUEUE` producer binding lives in `wrangler.jsonc` (§ Review-result
  signals). Unbound = the lane is off.
- `ALERT_WEBHOOK_URL` (NEW, optional, secret class): generic alert webhook
  for the sweep — set as a GitHub Secret (the Deploy workflow writes it to
  the Worker when set and deletes it when unset, so removing the GitHub
  Secret returns the Worker to log-only alerting; `.dev.vars` locally).
  Unset = log-only alerting.
- `PROD_ENV_MARKER` (NEW, environment **variable** — not a secret, never
  Worker env): the `production` environment carries it with the value
  `production`, and no other scope may define it. The production workflow
  asserts it before its first mutating step, which proves the **effective**
  value resolved to `production` — not which level supplied it (`vars`
  resolves environment → repository → organization, so another scope's
  `PROD_ENV_MARKER=production` would satisfy the assertion); it does not prove
  where a secret *value* came from either
  (§ Production approval gate and the tag gate, § One-time bring-up step 3).

## Maintenance (DEBT-01)

`review_failures` is an append-only per-attempt event log: a DLQ'd message
leaves up to 6 rows (1 initial delivery + `max_retries: 5` = 5 retries), so the
table grows with every failed attempt. Retention is **runbook-executed** —
the cron sweep counts this table and must never delete from it (AL-6: counting
must not edit what it counts); its only D1 writes are the paging audit row and
its own janitor lanes (§ Cron failure sweep).

Monthly (or when the table grows noticeably), delete rows older than 30
days — **but never a failure whose operator replay is still pending**. A
requested-but-unsent replay is durable recovery state living on its own failure
row, so the retention DELETE keeps every row that is requested and not yet sent;
deleting one would silently destroy an accepted recovery:

```bash
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
  "DELETE FROM review_failures
    WHERE created_at < datetime('now','-30 days')
      AND (maintenance_replay_requested_at IS NULL OR maintenance_replay_sent_at IS NOT NULL)"
```

Notes:

- The DELETE is bounded by `idx_review_failures_created` (migration 0010) —
  the same index the sweep's trailing-window scan uses, so the maintenance
  cost stays proportional to the deleted window, not the table size.
- `created_at` is ALWAYS the column DEFAULT `datetime('now')` format
  (`YYYY-MM-DD HH:MM:SS` UTC) — the TEXT comparison above depends on it
  (see `src/store/failure-store.ts` header, BUG-03 contract).
- The sweep's configurable alert window (24 hours by default, at most 168)
  is shorter than this 30-day retention window, so in-window rows are untouched.
- The second term is the pending-replay guard: a requested row is deleted only
  once its send resolved. Sent rows and never-requested rows age out as before,
  so the guard does not grow the table on its own.

### Replaying a maintenance-deferred delivery

A delivery the maintenance window could not hand back to the queue leaves one
`stage = 'maintenance_deferred'` `review_failures` row (see the consumer's
deferral path in `src/pipeline/consumer.ts`). Retry cover is **not**
`QUEUE_MAX_ATTEMPTS × backoff`: the first delivery never waits, so the real
cover is `(QUEUE_MAX_ATTEMPTS - 1) × 300 seconds` — with the deployed
`max_retries` that is 5 retries × 5 minutes = **25 minutes**. A window open
longer than that drops deliveries, and a deferral may also exhaust instantly when
the runtime offers no `message.retry` or the message is already on its last
platform delivery. Those are exactly the rows this procedure recovers.

Find the failure row first — the maintenance alert names only a count, and the
row is the unit of replay:

```bash
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
  "SELECT id, target_id, owner, repo, pr_number, created_at,
          maintenance_replay_requested_at, maintenance_replay_sent_at
     FROM review_failures
    WHERE stage = 'maintenance_deferred'
    ORDER BY created_at DESC LIMIT 20"
```

If no D1 failure row is found for a final maintenance-window delivery, check the
DLQ (`review-dlq-prod`). A delivery whose failure-record write fails is left unacked
and routed to the DLQ instead of being acked; it has no row for this replay path.

Then request ONE replay, as a signed-in platform operator (the route sits behind
the same `_internal_admin` gate as every other admin route — no cookie, a
non-operator account or an unbound DB answers the framework 404). The POST
carries **no body and no secret**; the failure id is the only input:

```bash
curl -i -X POST "https://<worker-host>/_internal_admin/api/maintenance-deferred/<failureId>/replay" \
  -H "cookie: __Host-mstar-session=<operator session cookie>"
```

Close the window first, through the same console surface (`PATCH
/_internal_admin/api/runtime` with `{"maintenance":{"enabled":false}}`); confirm
with `GET /_internal_admin/api/runtime` that `maintenance.enabled` is `false`
before requesting a replay.

Preconditions and responses (frozen):

| Condition | Status | Body |
|---|---|---|
| unknown failure id | 404 | `{"error":"unknown_failure"}` |
| row is not `maintenance_deferred` | 409 | `{"error":"not_maintenance_deferred"}` |
| maintenance window **active** | 409 | `{"error":"maintenance_active"}` |
| maintenance settings unreadable | 503 | `{"error":"maintenance_unreadable"}` |
| target, bot or workspace gone | 409 | `{"error":"target_unavailable"}` |
| no `REVIEW_QUEUE` binding | 503 | `{"error":"queue_unavailable"}` |
| request batch itself failed | 500 | `{"error":"replay_request_failed"}` |
| new request, queue send resolved | 202 | `{"failureId":"…","state":"sent"}` |
| new request accepted, send/stamp did not resolve | 202 | `{"failureId":"…","state":"requested"}` |
| repeated request (no new send) | 200 | `{"failureId":"…","state":"requested"\|"sent"}` |

Every refusal above happens **before** any state or audit write: a refused
request leaves the row exactly as it was, so it is safe to retry once the real
cause is fixed. The window must be **off** for a new request — the route writes
the queue, and only an open window may do that.

What a 202 means, and what it does not:

- **`state: "sent"`** — the queue accepted the job and the sent stamp is written.
  Nothing more is owed.
- **`state: "requested"`** — the request is durably recorded and the sweep owns
  the send. The 15-minute sweep retries it while the window is readable and open,
  reconstructing the same payload. Re-POSTing is harmless: it answers 200 from
  the row's own stamps and never sends twice.
- **Current head, not the old delivery.** The old carrier stores failure
  identity only — no original body, no comment id. Replay is a FRESH review of
  the PR's **current** head, resolved by the consumer like any other job; a
  force-pushed PR reviews the new head. It is not an exact re-delivery and it is
  not a forced rerun: an existing completed review for the current head is
  reused by the consumer's done/D1 guard, so a replay after the review already
  landed costs nothing.
- **At-least-once transport.** The queue send and the sent stamp cannot commit
  atomically, so a crash or a concurrent sweep can enqueue the job twice. The
  consumer's checkout-SHA done/D1 guard is the completed-review backstop; do not
  expect exactly-once enqueue.

If a row stays `requested` across several sweeps, diagnose in this order:

1. **Maintenance still open?** The sweep's replay lane is closed while the
   window is enabled or unreadable. Close the window and wait one sweep.
2. **Target gone?** `target_unavailable` rows stay pending, visible and unsent by
   design — they are never resurrected. Restore the target's bot/workspace
   ownership, or accept the row as historical: it ages out under § Maintenance
   retention only after it is sent, so a stuck row stays visible rather than
   disappearing.
3. **Send keeps failing?** The sweep logs `maintenance_replay_outbox_send_failed`
   with the failure id and a redacted detail, and `maintenance_replay_outbox`
   with `sent` / `failed` / `target_unavailable` counts per pass. The row's
   `maintenance_replay_last_attempt_at` moves on every attempt, including a dead
   target, so a failing or unavailable row rotates behind the others instead of
   owning the sweep — a healthy backlog therefore progresses one slot per sweep.

Repair for a stuck pending row: fix the named cause (close the window, restore
the target, restore the queue binding), then wait for the sweep. That is the
normal exit — the request stays durable and the sweep retries it, and the row
keeps its own place in the rotation, so nobody has to touch the row by hand.

Clearing the request stamp is **not** a repair step: it abandons that accepted
recovery. The stamp is the only thing that keeps the row in the sweep's outbox
and the only thing that protects it from § Maintenance retention, so a cleared,
unsent row is neither retried nor preserved. There are exactly two exits, and
neither one is "clear the stamp":

- **Keep it pending** — the default whenever the target can still come back.
  Change nothing: the request stays durable and the sweep retries it. The row
  rotates to the back of the queue on its own — every attempt stamps
  `maintenance_replay_last_attempt_at`, dead targets included — so it never
  blocks other replays and never ages out while unsent.
- **Delete it** — only after confirming the target cannot be restored and the
  recovery is being withdrawn. This drops the failure record itself along with
  the request; that loss is the point, so state it before running it:

```bash
wrangler d1 execute mstar-inspector-prod-db --remote --env production --config wrangler.local.jsonc --command \
  "DELETE FROM review_failures WHERE id = '<failureId>' AND maintenance_replay_sent_at IS NULL"
```

Do not clear only `maintenance_replay_requested_at`: that leaves the failure row
behind, unprotected and unscheduled, and a repeat POST then has to be requested
from scratch. There is deliberately no "replay all" action: replay is one
failure row, one request, one send.
