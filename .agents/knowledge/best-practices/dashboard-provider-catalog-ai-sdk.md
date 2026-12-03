---
module: dashboard / provider catalog (ai-sdk ecosystem + workers-ai template tier)
date: 2026-09-04
last_updated: 2026-12-03
problem_type: best_practice
category: best-practices
severity: medium
tags:
  - provider-catalog
  - ai-sdk
  - models-dev
  - workers-ai
  - custom-providers
  - byok
  - provider-verify
  - multi-key-pools
related_components:
  - src/pipeline/provider-catalog.ts
  - scripts/generate-provider-catalog.ts
  - scripts/provider-catalog/generated/omp-provider-verify.json
  - src/dashboard/provider-verify.ts
  - src/dashboard/app-config-store.ts
  - src/dashboard/index.ts
  - src/contracts/provider-catalog.generated.ts
---

# Sourcing the provider catalog from models.dev (ai-sdk ecosystem) with a template tier

## Context

The BYOK dashboard hand-maintained a 19-entry provider map (`src/pipeline/providers.ts`). The 2026-09 provider-catalog rework replaced it with a generated catalog (PM decision, user-directed): ai-sdk-ecosystem metadata via a pinned **models.dev** snapshot, plus Cloudflare Workers AI as an entry — evaluated and rejected for ai-sdk runtime adoption, and `void` verified to have no provider catalog surface (T0 verdict 2026-09-04).

## Guidance

- **Generated static module, zero runtime network**: `scripts/generate-provider-catalog.ts` reads a vendored `models.dev-<date>.json` snapshot and emits the generated contract `src/contracts/provider-catalog.generated.ts` (regen byte-identical; a later consolidation pass moved the SSOT from the pipeline module into the generated contract — full breadth: 1 builtin (`opencode`) + the models.dev breadth rows (the count tracks the pinned snapshot) + the curated workers-ai template + the omp union rows; enumeration rules: the builtin-sourceKey exclusion (models.dev key that only feeds the builtin's size table/docs) + dedupe + id-regex skip-count + the omp-owned mixed-protocol keys (key membership in `ownsSnapshotKeys` ALONE suppresses the models.dev row — the union's single row for that provider owns the key, and there is no fallback breadth row when the union ships nothing materializable for it), then the union rules). `src/pipeline/provider-catalog.ts` remains the hand-written pipeline face (`export *` from the contract + the `../review/runtime` re-export the consumer imports). No ai-sdk runtime dependency — the ai-sdk ecosystem is the *metadata source*, not an execution layer; the runner remains omp + `models.yml`.
- **Two tiers, one builtin**: `builtin` = exactly `opencode` — the only Provider the runner consumes through an allowlisted key pool, with its env name, base URL, protocols and vocabulary derived from the installed omp `opencode-zen` record (keys/chains stay stored under `opencode` and the runner boundary rewrites them via `PROVIDER_RUNTIME_IDS`). Every other Provider — including the former builtins — is a `template`: upstream-derived metadata, most of it from the omp native record (label / base URL / protocols / vocabulary) once the provider ships a declarable protocol, else from the models.dev breadth row. A former builtin whose product id differs from its upstream id reappears under the upstream id (`gemini`→`google`, `copilot`→`github-copilot`, `azure-openai`→`azure`, `ai-gateway`→`cloudflare-ai-gateway`, `ark`→`volcengine`). A models.dev provider whose native protocols all sit outside `CUSTOM_PROVIDER_API_IDS` keeps one **catalog-only** row (`catalogOnly: true`, api = the native protocol, e.g. `google-generative-ai` / `azure-openai-responses`): discoverable metadata, never materializable — the SPA's `providerFormKind` sends it to the existing console/custom-endpoint branch and the server refuses `op=add-template-provider` for it. Cursor is removed: its omp protocol (`cursor-agent`) has no declaration equivalent, it is not a models.dev key, and no stored data exists.
- **Workers AI = template**: OpenAI-compatible REST endpoint with account-id templated base URL, materialized as a custom-provider declaration whose key is transported under its own provider id in the credential payload, plus the custom-provider verify probe. Never a builtin-style env-name entry — a builtin id is runner-consumable by contract (allowlisted pool + a models.yml block), and Workers AI has no capability-host block to synthesize.
- **Three pinned inputs, one generated artifact**: (1) the dated models.dev snapshot, (2) the generator's single builtin spec (product id, label, runtime omp id) + curated `workers-ai` template, (3) `scripts/provider-catalog/generated/omp-api-key-providers.json` — a vendored snapshot of the omp SDK's API-key LLM providers (its header names the omp version, the extraction date and the extraction rules: `src/models.json` decoded through the package's own `getBundledModels` — the runtime's authoritative vocabulary — plus seed api/base-url and `api-routes` per-model protocols). `bun run provider:catalog` re-extracts both vendored snapshots from the INSTALLED `@oh-my-pi/pi-catalog` and regenerates the contract, so a dependency bump refreshes the catalog in one command. The generator merges (3) AFTER the models.dev breadth pass, so rules can see every earlier row.
- **Union rules (each counted in the generated header)**: (a) id already in the catalog (builtin, template, or a models.dev key a builtin consumed) → skip; (b) omp id is a naming alias of an existing catalog row — including the builtin's runtime id (`opencode-zen` → `opencode`) → skip and record the mapping; (c) non-model provider (no API-key env, search/local-inference) → skip; (d) not materializable — id fails `CUSTOM_PROVIDER_ID_PATTERN`, `api` outside `CUSTOM_PROVIDER_API_IDS`, or a URL placeholder other than `{account_id}` (OAuth/device-code-only logins are recorded here too). A models.dev provider whose native records are all non-declarable becomes the catalog-only row above instead of being dropped; a non-models.dev custom-login provider with the same shape is omitted (cursor). Every surviving record becomes a `template` row with a null `envName`, the mapped protocol, the base URL (null when omp ships none or only a loopback `http://` default) and the seed vocabulary verbatim. The 20-id prefill cap this card originally recorded was removed in the model-selection change: the catalog now carries each provider's full snapshot vocabulary (the settings payload grows accordingly, ~30 KB gzipped), while the store's 128-id bound (`MAX_CUSTOM_PROVIDER_MODEL_IDS`) still clips what a template materializes.
- **Mixed-protocol providers are ONE row, the protocol a selectable option**: a custom-provider declaration carries exactly one `api`, but a provider serving different protocols per model is one product row, not four. The union groups records by `sourceProviderId ?? id` and emits one `template` row under the provider id — its `api` / `baseUrl` / `models` scalars are the DEFAULT protocol (the base record, whose id is the provider id), and an optional `protocols` array carries every materializable protocol (default first, the rest in `api` order), each with its own `api`, `baseUrl` and vocabulary. `protocols` is ABSENT on a single-protocol row (its scalars already are its one option), so the rest of the catalog keeps the seven-key entry shape. The label carries no protocol suffix: the choice lives in the add form, which repoints the base URL field and posts the chosen `api`; a provider that already holds a declaration keeps the stored protocol (remove-then-add is the path to another one, and the keys go with it). When omp owns a key the models.dev breadth pass would otherwise claim, `ownsSnapshotKeys` suppresses that single models.dev row — the union row owns the key.
- **Collapsed per-protocol ids stay readable, never written**: the record ids a merged row absorbed (`commandcode-anthropic` and friends) become the generated `LEGACY_PROVIDER_IDS` map (old id → provider id). It is READ-ONLY — consulted by the group label, `catalogLimitsFor` and the usage probe — so no migration exists, no stored declaration is rewritten, and no save can recreate such an id as a catalog row.
- **The size table's donor rule**: a union row registers the models.dev key its id names only when its own vocabulary overlaps that key's limits; `buildModelLimits` then iterates `models` plus every `protocols[*].models`, so the vendor's context/output numbers cover the ids the provider actually serves. An omp-owned row whose vocabulary uses a different id dialect than models.dev stays unsized (the table states no number it does not have), catalog-only rows stay unsized, and a row whose id is not a snapshot key registers nothing. The gate is "the declaration's base URL equals the row's own or any of its protocols' base URL" (`catalogEndpointsMatch`, one helper the Worker and the SPA both evaluate), so a private endpoint reusing the id borrows no number.
- **`typesafe` protocol**: `CUSTOM_PROVIDER_API_IDS` carries it, and the custom verify probe treats it as the OpenAI-shaped Bearer `GET {base}/v1/models` path (omp's own TypeSafe discovery). Known limit: Command Code's public models endpoint answers 2xx without a valid key, so that probe cannot reject a bogus key — omp's `/alpha/whoami` check is deliberately out of scope.
- **Mirror discipline**: the dashboard mirror (`PROVIDER_IDS` = builtin ids, `PROVIDER_META` = full catalog) re-exports the generated contract (structurally assigned), and parity tests lock the builtin set + generator id-regex grammar so a regen cannot silently desync the faces. Dashboard imports the `src/contracts` module, never the pipeline face (Q2 boundary).
- **Secrets**: template materialization follows the existing verify-first custom-provider flow (key verified outbound before persist; secretbox envelope unchanged).

## Verification surface: validation-only, omp-aligned (2026-10-30)

A provider key is checked by a **GET** against a models/usage/identity endpoint — never by a chat completion. The verify module is the single surface (`src/dashboard/provider-verify.ts`). Builtin verification is documented rather than derived: the sole builtin (`opencode`) has no omp `validate "models-endpoint"` rule, so `DOCUMENTED_VERIFY_ENDPOINTS` carries its `GET https://opencode.ai/zen/v1/models` row. Template providers verify through their custom declaration's base URL. The vendored omp snapshots remain the extraction source for catalog metadata:

- `scripts/provider-catalog/generated/omp-provider-verify.json` — every `validate "models-endpoint"` entry of omp 18.13.3 (28 entries; its header names the source version, the extraction date, the extraction rules and omp's three headers hooks). omp issues `GET <url>` + `Authorization: Bearer` for these, which is exactly the dashboard's `models` spec kind.
- `scripts/provider-catalog/generated/omp-api-key-providers.json` — the union snapshot; its `excluded.alias` map names upstream ids that coincide with a catalog row. The verify surface no longer reads that map: with one builtin, the documented row is the whole builtin inventory.
- Verification has three distinct surfaces. **Builtin** (`opencode` only): the documented spec, keyed by `PROVIDER_IDS_BUILTIN`, and the module **throws at load** if that table misses a builtin. **Template declaration**: no builtin spec — the key is verified against the declaration's own base URL (`customProbeCanRejectKey`), so `ok` requires a key-rejecting host and everything else records `reachable`. **Catalog-only row**: no builtin spec and no materialization, so it has no verify path at all; the add flow offers the custom-endpoint form instead. `verifyProviderKey` on any id outside the builtin inventory returns `unsupported_provider` — that is a non-builtin id, not a broken builtin.
- **One allow-list decides `ok` vs `reachable`**: `KEY_REJECTING_MODELS_PROBE_URLS` is DERIVED, never hand-copied — every builtin spec carrying the `keyRejecting` marker contributes its own `url`, plus one documented supplement (TypeSafe's `https://api.typesafe.ai/v1/models`). `builtinProbeCanRejectKey` reads that marker on the spec itself; `customProbeCanRejectKey` reads the derived map against the URL the declared base derives. `saveVerifiedKey` and `addCustomProviderKey` both write the resulting `ok`/`reachable`, so no successful verify leaves a NULL `verified_status`. OpenRouter is the cautionary case: its `/api/v1/models` is a public catalog (200 for any bearer), so its spec stays there (the list is what fills the chain dropdown) and it carries NO marker — a verified OpenRouter save records `reachable`. omp's stricter `GET /api/v1/auth/key` check is not a model list and must never become the spec.
- Every request carries `Accept: application/json` and an explicit `User-Agent` (`VERIFY_USER_AGENT`); auth headers are unchanged. `x-opencode-session` is an omp SDK inference header and must never appear here.
- Custom declarations: the probe URL comes from `new URL()` normalization of the declared base URL with ONE rule — a trailing-slash-stripped path ending in `/models` is kept, one ending in `/v1` gets `/models`, anything else (a bare origin included) gets `/v1/models`; the declaration's query/fragment is dropped, and an unparseable base URL returns `unreachable` instead of throwing. The key-rejecting allow-list is judged on that derived probe URL, so a query/fragment suffix no longer changes the verdict. A redirect that lands on another origin is `unexpected_response` on all three verify paths (models / probe / custom), judged before the status code; a same-origin redirect keeps the ordinary decision.
- Multi-key custom pools: `op=add-custom-provider-key` reads the stored declaration, verifies against ITS endpoint (so the route cannot move the endpoint), then appends through the store's `addCustomProviderKey` — no declaration rewrite, endpoint lock untouched, `MAX_KEYS_PER_PROVIDER` enforced. The appended row carries its verification bookkeeping (`verified_at` + `ok`/`reachable` from `customProbeCanRejectKey(declared.base_url)`), i.e. the same state the declaration's own key got; it is never left NULL after a successful probe.

Tests that lock this: the verify suite's no-inference invariant (source scan + one GET/no-body per verifiable builtin), the base-URL shape table, the header assertions, and the route tests for append / cap / failed-verify / undeclared id.

## Display tier vs runner tier (dashboard-UX rework, AD-547)

The builtin tier doubles as the runner-consumable BYOK allowlist, so a UI-facing regroup (常用: the sole builtin `opencode`; every other row shown under 目录模板) must **never** re-tier the catalog. Locked mechanism:

- The generator emits an additional frozen `PROVIDER_IDS_COMMON` array (display-only; guard tests pin its exact order + ⊆ BUILTIN + frozen + runner surfaces byte-unchanged).
- The settings route stamps each assembled entry with `display_group: "common" | "catalog"` (= `PROVIDER_IDS_COMMON.includes(id)`); array order and `tier`/`eligibility` semantics stay untouched, so the server never regroups.
- The SPA groups the picker by `display_group` only; **form/config branching must never read it** (mechanics stay keyed to `tier`/`eligibility`/`catalog_only` — a demoted builtin materializes through the template form, a catalog-only row through the console/custom-endpoint branch). A negative pin proves SettingsPage has zero `display_group` references outside the picker grouping.

Red line for any future change: `PROVIDER_IDS_BUILTIN` / `PROVIDER_ENV_NAMES` / `providerEnvName` / verify-save-consumer faces are byte-semantics frozen; display grouping rides only the added array + stamped field.

## Why This Matters

A hand-maintained provider list rots; a generated one from a pinned upstream snapshot stays auditable (snapshot date in header) and reproducible (byte-identical regen), while the tier model keeps the runner contract (builtin allowlist + pool transport, models.yml synthesis) untouched.

## When to Apply

Adding/updating providers, refreshing the models.dev snapshot, onboarding another template-tier provider (any OpenAI-compatible gateway works through the same materialization path).

## Examples

- `scripts/generate-provider-catalog.ts` — generator with snapshot header + idempotency.
- `add-template-provider` op (settings POST family) — workers-ai materialization reference.

## Widening the catalog vocabulary is a payload AND a DOM decision

The generated `provider_catalog[].models` list feeds three places: the settings payload, the card's model disclosure, and (through `groupMeta`'s `catalog?.models ?? declaration?.model_ids` order) the disclosure's contents. The disclosure answers "what models does this provider offer" from the CATALOG; the model picker is where the stored declaration (what the App actually exposes) is edited. Removing a prefill cap therefore doubles the cost: the JSON grows (one snapshot provider alone carries ~594 ids, ~125 KB raw / ~30 KB gzipped across the file), and any surface that renders the array unbounded grows with it. Bound the rendering with a scroll cap whenever the array is widened, and keep the store bound (`MAX_CUSTOM_PROVIDER_MODEL_IDS`) as the separate limit on what may be persisted.
