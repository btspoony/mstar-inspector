---
module: ops-deploy-wrangler-account
date: 2026-09-01
last_updated: 2026-09-01
problem_type: runtime_error
category: runtime-errors
severity: medium
symptoms:
  - '`wrangler d1 execute --remote` and any other account-scoped wrangler call fail with APIError 7403 "The given account is not valid or is not authorized to access this service"'
  - the error appears only on machines or shells where `CLOUDFLARE_ACCOUNT_ID` is exported, while the same token succeeds from other machines
  - the `accountTag` named in the error belongs to an account that does not own the Worker/D1, a value left stale by an account migration or re-org
root_cause: Wrangler prefers an explicit `CLOUDFLARE_ACCOUNT_ID` over token-derived account resolution, so a stale exported value makes every account-scoped API call fail with 7403 even though the token itself is valid.
resolution_type: environment_setup
applies_when:
  - "wrangler (d1 execute / deploy / secret) fails with Cloudflare API error 7403 'The given account is not valid or is not authorized'"
  - "Cloudflare operations work for one teammate/machine but fail from another checkout"
  - "Auditing which Cloudflare account a Worker/D1 actually lives in before deploy"
tags:
  - cloudflare
  - wrangler
  - account-id
  - env-hygiene
---

# wrangler 7403 "account is not valid or is not authorized" — stale CLOUDFLARE_ACCOUNT_ID env

## Problem

`npx wrangler d1 execute DB --remote --config wrangler.local.jsonc …` (and any account-scoped wrangler call) fails with:

```
APIError 7403 — "The given account is not valid or is not authorized to access this service"
accountTag: <old-account-id>
```

The token is fine; the operation succeeds from other machines.

## Symptoms

- Error appears only on machines/shells where `CLOUDFLARE_ACCOUNT_ID` is exported.
- The `accountTag` in the error names an account that is NOT the one owning the Worker/D1 (stale after an account migration or re-org).
- Recurred in this repo across three iteration passes (hit live 2026-08-31 — `docs/deploy.md` records the account-id trap and the CI account-verification step that now guards it; the stale value sat in env for several iterations until a pre-flight caught it).

## What Didn't Work

- Re-logging in (`wrangler login`) — token was already valid; the env var overrides account resolution.
- Retrying / network diagnostics — nothing wrong with connectivity (this repo hit a coincidental GitHub TLS outage the same day; do not conflate the two).

## Solution

Drop the stale env override so wrangler resolves the account from the API token's default:

```bash
env -u CLOUDFLARE_ACCOUNT_ID npx wrangler d1 execute DB --remote --config wrangler.local.jsonc --command "SELECT …"
# or: unset CLOUDFLARE_ACCOUNT_ID
```

Then fix the source: remove `CLOUDFLARE_ACCOUNT_ID` from the shell profile / `.env*` files that export it, or set it to the owning account (`<owning-account-id>`; the stale value `<old-account-id>` belonged to a previous org).

## Why This Works

Wrangler prefers an explicit `CLOUDFLARE_ACCOUNT_ID` over token-derived account resolution. When the env value names an account the token cannot access, every account-scoped API call fails with 7403 regardless of the token's actual validity — the error text points at the account, which is the tell.

## Prevention

- Ops runbooks (docs/deploy.md § Multi-App go-live) treat "unset/verify `CLOUDFLARE_ACCOUNT_ID`" as a pre-flight step, not tribal knowledge.
- One-off remedy: `env -u CLOUDFLARE_ACCOUNT_ID wrangler …`; durable remedy: purge the var from the environment that exports it.
- When the error names an `accountTag`, diff it against the account that owns the resource before touching credentials.
