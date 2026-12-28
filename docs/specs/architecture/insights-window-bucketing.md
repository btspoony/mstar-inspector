# Architecture: insights window bucketing

## Scope

The shared window-to-bucket contract for `findings_distribution`, `weekly_trend`, `daily_trend`, the token-usage `trend`, and their SPA display mirrors.

## Current state

### Window semantics

- `windowDays` is integer days, default 30. Values >90 are clamped to 90 by `clampWindow` at the store entry, the only clamp point; downstream queries bind the clamped value.
- Non-integers and negative values receive route 400; the store does not revalidate.
- All review aggregations share the window predicate `reviews.reviewed_at >= datetime('now', '-' || ? || ' days')` plus era gate `r.envelope IS NOT NULL`.
- The token-usage read applies the same clamp to a half-open `[now - windowDays, now)` window over `review_token_usage.occurred_at`, bound as ISO-8601 UTC strings from one supplied clock. Both cuts are UTC: the lower bound is inclusive and the upper bound is exclusive, so in a nonempty window a row exactly at the lower bound falls inside and a row exactly at the upper bound falls outside; `window=0` collapses both bounds onto one instant, so that window is empty.
- A summary is scoped by target id: the id is authoritative for a target read, which ignores `repo=` even when a client sends a stale name. The workspace-scope Insights repo selector and `repo=` filter resolve the caller workspace's live `review_targets` identity (`repo_owner`/`repo_name`, `COLLATE NOCASE`), not the historical `reviews.owner/repo` strings. A rename keeps the target id and its history, so the selector offers the current name and both cards stay on one repository.

### Granularity

- Clamped `windowDays > 30` means `"week"`; otherwise `"day"`. UI 7/30-day segments use days; 90 days uses weeks; direct 31–89-day URLs also use weeks.
- Day expression: UTC `date(...)`, in the same UTC domain as the window predicate.
- Week expression: `weekBucketSql(column)` — the single Monday-anchored `strftime` expression, parameterized by the ISO-8601 text column (reviews use `r.reviewed_at`, tokens use `u.occurred_at`). JavaScript mirrors it with `mondayOf` / `weekGrid`, synchronized by concrete-date pins.

### Wire and filling semantics

| Wire key | Granularity | Filling | Count semantics | Contract |
|---|---|---|---|---|
| `weekly_trend` | Always weeks, for any window | Raw SQL output; no zero fill; absent weeks omitted | reviews = `COUNT(DISTINCT r.id)` through LEFT JOIN, so a review without findings counts as 1; findings = `COUNT(f.id)` | Stable existing key |
| `findings_distribution` | Window-derived day or week | JS `dayGrid`/`weekGrid` zero fill, union observed bucket starts, partial first/last buckets, grid ordering | `by_severity` zero-filled grid only; no `by_category` | Stable single-series contract |
| `daily_trend` | Days only when clamped window ≤30; week windows return `[]` without running a query | `dayGrid` zero fill, union observed day starts, grid ordering | Same review/finding counts as `weekly_trend`, using days | Additive daily key |
| `token-usage.trend` | Window-derived day or week | `dayGrid`/`weekGrid` zero fill, union observed bucket starts, grid ordering | Per bucket: summed token columns, `requests`, `cost_usd`, and `COUNT(DISTINCT attempt_id)`; attempts are review attempts, not published reviews or usage rows | Additive token key |

- Daily rows: `{ day_start: string; reviews: number; findings: number }`, matching weekly rows with `week_start`.
- Token trend rows: `{ bucket_start: string; requests; input; cache_read; cache_write; output; total; cost_usd; attempts }`, granularity echoed once at `trend.granularity`. The provider/model `buckets` and `total` keep their prior shape; `attempts` and `trend` are additive.
- The 90-day trend card reads `weekly_trend`, not duplicated weekly data. SPA display zero-fills it using the payload `findings_distribution.bucket_start` grid; no API key changes.
- Category names are model-produced open-set free slugs, unstable across providers; their union is not a comparable metric. `by_category` is absent. Recurrence likewise has no stable cross-repository App-level meaning. Window predicates, granularity, grids and trend row shapes are unchanged by that exclusion.

### Quality metrics

Additive `quality_metrics` object on both the workspace-scope and target-scope insights summary; snake_case wire shape passes through the route untouched. Existing summary keys (`window_days`, `reviews_total`, `findings_by_severity`, `verdict_distribution`, `weekly_trend`, `daily_trend`, `findings_distribution`, `repos`) keep their names and values.

- Lifecycle outcomes: `total_findings`, `addressed_count`, `dismissed_count`, `open_count`, `addressed_rate`, `dismissal_rate`.
- `by_merge_class`: always all four keys `must-fix`, `should-fix`, `may-fix`, `nit`, each `{ total, addressed, dismissed, open }`. A finding whose `original_json.mergeClass` is missing or not one of the four still counts in the top-level lifecycle totals but lands in no merge-class bucket.
- Recheck truthfulness: `verified_fix_count` (`assessment_json.disposition = 'addressed'`), `non_fix_dismissal_count` (`disposition = 'dismissed'`), `unverifiable_count` (`disposition = 'unverifiable'`), and `unverifiable_by_reason` mapping reason to count. A missing or empty reason falls back to `unknown`; reason keys are ordered ascending.
- `top_categories`: up to 10 `{ category, count }` rows. Category is lowercased and trimmed; missing or empty becomes `uncategorized`. Tie-break is `count DESC, category ASC`.
- `hotspot_files`: up to 10 `{ repo, file_path, total, addressed, open }` rows, grouped by `(repo, file_path)` where `repo` is `owner || '/' || repo`. Missing or whitespace-only `filePath` is excluded. Tie-break is `total DESC, repo ASC, file_path ASC`.
- Cost efficiency: `total_credit_micros` (sum of consumed credits in the window), `cost_per_addressed_finding_micros` (`round(total_credit_micros / addressed_count)`), and `by_bot` rows `{ bot_id, bot_name, bot_workspace_name, bot_scope, reviews, addressed_findings, total_credit_micros, cost_per_addressed_finding_micros }` ordered `total_credit_micros DESC, bot_id ASC`, limited to 10. `bot_name`, `bot_workspace_name`, and `bot_scope` (`'owned' | 'shared' | null`) are gated by cross-tenant and soft-delete visibility: all three are `null` unless the bot is live (`deleted_at IS NULL`), its owning workspace is live, and the bot is owned by the current workspace or has `scope = 'shared'`.
- `by_bot[].reviews` is `COUNT(DISTINCT u.review_id)` over windowed `usage_events` (started executions), a different population from `reviews_total`, which counts windowed `reviews.reviewed_at`; the two counts need not match.
- `by_bot[].addressed_findings` is additive: each addressed finding in the clamped window is attributed to at most one bot — its single originating review. The originating review is the PR's bot review (`bot_id IS NOT NULL`, same `target_id`, `owner`, `repo`, `pr_number`) chosen by an ordered `LIMIT 1` selection: rank 0 when `round = first_seen_round AND head_sha = first_seen_sha`, rank 1 when `round = first_seen_round`, rank 2 when `head_sha = first_seen_sha`, rank 3 otherwise; within the best rank, latest `reviewed_at DESC`, then `id DESC`. The SQL joins `reviews r2` on the subquery's `id` and expresses the rank equivalence with a nested `MIN(CASE ...)` over the same PR bot reviews (the outer `CASE` rank equals that minimum), adding no batch statement or bind variable. Therefore `sum(by_bot[].addressed_findings) <= addressed_count`: a finding with no bot review for its PR, attributed to a bot with no windowed usage row, or cut off by the top-10 `by_bot` limit is omitted, never counted for more than one bot.

Data sources:

- `review_findings`: lifecycle, merge-class, category and hotspot queries filter on `created_ms` within the clamped window (`now - windowDays` in ms) and read `original_json` fields `mergeClass`, `category`, `filePath`.
- `review_finding_rounds`: recheck queries filter on `created_ms` within the clamped window and read `assessment_json.disposition` / `assessment_json.reason`.
- `usage_events` + `billing_credit_entries`: credit totals and per-bot credits filter both `usage_events.occurred_at` and `billing_credit_entries.created_at` within the same clamped window, and count `billing_credit_entries.kind = 'consume'` only, joined by `(review_id, seq, workspace_id)`. The per-bot aggregation starts from usage rows and LEFT JOINs credit and addressed-finding aggregates, so a bot with zero credited consumption (for example a BYOK zero-rate review) still appears with `total_credit_micros: 0`.
- `reviews`: every query joins through the review's tenant target scope; the workspace `repo` filter also narrows usage/credit/recheck rows.

Scoping:

- Target vs workspace scope follows the same live `review_targets` (`deleted_at IS NULL`) predicate as the rest of the aggregation.
- Workspace `repo=` matches the live target `repo_owner`/`repo_name` with `COLLATE NOCASE`; a target-scope read ignores `repo=` and never echoes it.
- The window is the shared clamped `windowDays <= 90`; every statement binds a constant number of parameters (no per-target binds).

Null and default semantics:

- `addressed_rate` and `dismissal_rate` are `null` when `total_findings === 0`; `cost_per_addressed_finding_micros` is `null` when the addressed count is 0; a `by_bot` row's cost is `null` when its `addressed_findings` is 0.
- An empty workspace or window returns the full zero-filled default shape (`0` counts, `null` rates and cost, all four merge-class buckets at zero, empty arrays/objects).
- Wire field names contain zero internal `RP` terminology: no key is `rp`, and no key contains `_rp` or `rp_` (case-insensitive).

### SPA mirrors

- `parseInsights` requires aggregation keys; missing/malformed data falls back to null. Only opt-in `repos` tolerates absence; `daily_trend` is required.
- SPA granularity mirrors `data.window_days > 30`, using the effective clamped wire echo. The intentional mirror is documented; SPA does not import a dashboard leaf or require a shared module.
- Chart x-axis uses `formatDateLabel` fixed `M/D` in every locale. Above 8 buckets, label every other bucket, always the first. `TrendChart` and `StackedBarChart` both declare `X_LABEL_MAX_VISIBLE = 8`; changes must synchronize both.

## Invariants

- Never introduce a second SQL or JavaScript day/week definition: every week-bucketed query builds through `weekBucketSql`, every grid through `dayGrid`/`weekGrid`.
- All consumers use the one clamped window and Monday-anchored grid.
- Quality metrics wire keys never expose internal `RP` terminology; null rates/costs are explicit wire `null`, never omitted or coerced to zero.
- Review counts include zero-finding reviews; findings count actual finding rows.
- Attempt counts are distinct `attempt_id` values over usage rows; one attempt may carry several provider/model rows, and a retry is a separate attempt. The payload attempt total is the sum of the trend's per-bucket counts — an attempt's rows share one `occurred_at` and are replaced atomically, so each attempt lands in exactly one bucket and no separate count query runs.

## Where it lives

- `src/dashboard/insights-store.ts`: `clampWindow`, `weekBucketSql`, shared predicates and aggregation queries.
- `src/dashboard/insights-dates.ts`: `mondayOf`, `dayGrid`, `weekGrid`.
- `src/dashboard/token-usage-store.ts`: `readTokenUsage` — tenant-scoped provider/model aggregate plus the `attempts` and zero-filled `trend` fields.
- `src/spa/pages/data.ts`: `parseInsights` and wire guards.
- `src/spa/components/charts/TrendChart.tsx`, `src/spa/components/charts/StackedBarChart.tsx`: display grids and label cadence.
- `tests/dashboard/insights-store.test.ts`, `tests/dashboard/target-token-usage-routes.test.ts`: bucket/count/grid pins.
- `tests/dashboard/insights-quality-metrics.test.ts`, `tests/dashboard/insights-quality-metrics-route.test.ts`: quality-metrics store and route contract pins.

## Change obligations

New time-bucket faces reuse `weekBucketSql` / `date()` and `dayGrid` / `weekGrid`, derive granularity from the clamped window, add an additive wire key, required parser field and row guards. Any shape, filling or count change to a stable key requires explicit architecture review, never an incidental implementation change.
