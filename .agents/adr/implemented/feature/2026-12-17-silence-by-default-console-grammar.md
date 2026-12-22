# ADR: Silence-by-default tenant console grammar and static UX gate

Status: implemented — DESIGN.md Default-Omit grammar, `TableGroupRow`, unit-headed pure-value Credits cells, list-page `MetricBand` removal and four pure `ux-rules.ts` scanners wired into `scripts/design-system-check.ts`; the integrated tree reports 0 findings.
Date: 2026-12-17
Spec: docs/specs/feature/app-detail-visibility.md § Units

## Problem

The tenant console asserted facts the reader did not need and repeated
information it already named. Page and section descriptions restated controls
already on screen; empty states explained why an empty list was empty; Bots and
Targets rendered `MetricBand` stat panels that duplicated row counts; grouped
table headers trailed the group count in a right-aligned `justify-between` span
across the value columns; and Credits surfaces repeated `Credits` in every row
even where a column header could state the unit once. Some descriptions also
leaked retired or out-of-plan paths — the under-All shared-bot hint and the
"use your own GitHub App" review advice — contradicting the shipped plan model.

Separately, the Bots list `本月已用` column lacked a `(Credits)` header while
its capped cell carried the unit as a suffix, so the list diverged from the
unit-heading format used by the other Credits surfaces. Nothing in static CI
prevented these copy, unit and structural patterns from returning.

## Decision

**Descriptions are Default-Omit.** `DESIGN.md:1044-1052` (`### List page`) states
that a `description`, `subtitle` or `emptyDescription` is omitted unless it
states one of five non-obvious facts — irreversible consequence,
permission/read-only boundary, inheritance/activation rule, timezone/unit scope,
or action prerequisite/URL stability — and that copy never references hidden or
retired controls or out-of-plan capabilities. Self-explanatory `PageHeader`,
`FlowSection` and `EmptyState` copy was removed from both dictionaries and its
callers across Bots, Apps, Repositories, Bot settings, Settings, Members, pull
requests, insights and delivery. The five boundary categories remain intact:
`workspace.deleteDescription`, `support.readOnly`,
`workspace.defaultPolicyDescription` / `workspace.billingPendingFreeGrantHint`,
`workspace.usageWindow` / `botDetail.usage.utcHint`, and the
`workspace.nameDescription` URL clause with `settings.providersCopy`. Corrected
contradictory strings include `targets.addDialog.sharedBotNotInPlan`,
`workspace.usageNotInPlanHint` and `workspace.usageNotDesignatedHint`; `zh-CN`
and `en` keep key parity.

**Group counts sit inline beside the group title.** `TableGroupRow`
(`src/spa/components/TableGroupRow.tsx:8-35`) renders one `TableRow`/`TableCell`
band (`data-slot="table-group-row"`) whose title and count share an
`inline-flex` row, with an optional hint beneath. The Bots table uses it for
both groups (`src/spa/pages/BotsPage.tsx:168`), replacing the `colSpan` header
with a trailing `justify-between` count and removing `botMetrics` and
`MetricBand`. `TargetsPage` also drops its `MetricBand`; detail pages keep their
metric bands where a summary is the surface's job. `DESIGN.md:1054-1059` states
the rule, and `LIST_PAGE_ROOTS` (`src/design-system/ux-rules.ts:65-70`) pins the
four list roots the gate checks.

**Uniform Credits units lift into the header or heading; cells show pure
values.** `DESIGN.md:1056-1059` and `DESIGN.md:1296-1298` state the unit rule and
the ledger rule. `credits.usedThisMonthColumn` (`本月已用 (Credits)` /
`Used this month (Credits)`, `src/i18n/zh-CN.ts:219`, `src/i18n/en.ts:246`) heads
both the Bots list and the App detail chain (`src/spa/pages/BotsPage.tsx:259`,
`src/spa/pages/AppDetailPage.tsx:428`). `usageCeilingDisplay`
(`src/spa/pages/credits.ts:25-48`) returns the pure capped ratio
`{used} / {ceiling}` or the unlimited form `{used} / ∞`; the unlimited cell
keeps an `aria-hidden` Infinity icon inside a wrapper whose `title` and
`sr-only` label carry `credits.unbounded` (`不限` / `no ceiling`) or
`credits.unboundedOwn` (`不限（自有机器人）` / `unlimited (own bot)`)
(`src/spa/pages/BotsPage.tsx:273-277`). The chain row's spend cell and capped
ceiling render pure numbers through `creditAmount`
(`src/spa/pages/AppDetailPage.tsx:439,465`), and the disclosure label
`apps.chain.detailCeiling` reads `每月上限 (Credits)` / `Monthly cap (Credits)`
(`src/i18n/zh-CN.ts:654`, `src/i18n/en.ts:700`, rendered at
`src/spa/pages/AppDetailPage.tsx:525`) with the same unlimited labels when
unbounded or owned. `workspace.billingLotAmounts` states the unit once
(`{remaining} / {granted} Credits`, `src/i18n/zh-CN.ts:879`,
`src/i18n/en.ts:937`, called with `creditNumber` at
`src/spa/pages/WorkspaceBillingTab.tsx:247-250`); `workspace.billingLedgerHeading`
carries `(Credits)` once (`src/i18n/zh-CN.ts:882`, `src/i18n/en.ts:940`, rendered
at `src/spa/pages/WorkspaceBillingTab.tsx:323`) and each ledger row renders a pure
signed amount with an accessible `"<signed> Credits"` label (`aria-hidden` figure,
`sr-only` unit)
(`src/spa/pages/WorkspaceBillingTab.tsx:333-352`). The `BotDetailPage` standalone
ceiling and metric surfaces and the installed-face metric band are unchanged.
Accessibility is preserved through the unit-headed column/heading plus
`title`, `sr-only` and `aria-label`, so RP still never renders.

**The grammar is enforced by pure static rules.** `src/design-system/ux-rules.ts`
adds the `RuleId` values `table-group-count`, `unit-in-cell`,
`list-page-metric-band` and `stale-tenant-copy` (`src/design-system/ux-rules.ts:13-16`).
It exports pure scanners `scanTableGroupCounts` (`:849`), `scanUnitInCells`
(`:919`), `scanListPageMetricBand` (`:954`) and `scanStaleTenantCopy` (`:978`),
plus `LIST_PAGE_ROOTS` (`:65-70`) and the narrow
`BANNED_TENANT_COPY_PATTERNS` (`:78-88`). The unit-in-cell rule derives its
unit-headed keys from top-level dictionary values containing `(Credits)` and
skips metric-band summary figures and unit-stripped formatter results.
`scripts/design-system-check.ts:760-766` runs all four scanners alongside the
existing rules with sorted, deduplicated findings, and
`buildDriftReport` (`src/design-system/ux-rules.ts:1001-1011`) folds them into
the hard drift findings. `scripts/design-system-check.test.ts:418-720` carries
positive and clean-negative fixtures for each rule plus determinism and drift
wiring checks.

## Alternatives considered

- **Minimal copy-only sweep.** Editing the verified copy instances without the
  DESIGN.md grammar, `TableGroupRow` or static rules would quiet today's pages
  but leave descriptions normalized as default, let per-row units and trailing
  group counts return, and give CI no signal. Rejected.
- **Generic prose and `Bot` lint across every description.** The falsifier
  rejected a broad regex: banning generic `Bot` in `zh-CN` would match
  legitimate existing keys and exceed the 20% false-positive budget, and an
  unbounded `your own GitHub App` token matched the legitimate
  `apps.noAppsDescription` create-an-App instruction. The gate therefore keeps
  only the narrow `BANNED_TENANT_COPY_PATTERNS`; `your own GitHub App` was
  narrowed to `your own GitHub App review`, and generic `Bot` lint is
  intentionally omitted.
- **Keep per-row Credits units.** Repeating `Credits` in every row was the
  duplication this grammar removes. A screen reader does not need a visible
  suffix when the header states `(Credits)` and the cell exposes the full unit
  and unlimited/own-bot semantics through `title`, `sr-only` or `aria-label`;
  keeping both would preserve the noise. Rejected.
- **Manual review instead of static rules.** The verified defects returned
  through unrelated page edits, and prose review cannot reliably catch a
  trailing span or formatter added under a unit-headed column. Pure scanners
  with fixture tests run in the existing `design-system-check` gate without a
  parser dependency or allowlist entry. Rejected.

## Consequences

- `bun scripts/design-system-check.ts` fails CI when a list page regains
  `MetricBand`, a grouped table header trails its count with `justify-between`,
  a unit-headed Credits column renders a suffixed formatter in a cell, or a
  top-level dictionary reintroduces a banned stale token. The allowlist stays
  empty.
- The tenant copy inventory is smaller and `zh-CN` / `en` remain aligned; the
  five essential boundary copy categories (destructive, permission/read-only,
  inheritance/activation, timezone/unit scope, action prerequisite/URL
  stability) are preserved.
- Generic `Bot` prose lint is intentionally omitted; any future banned-copy
  token must be proved not to match legitimate tenant copy before it is added to
  `BANNED_TENANT_COPY_PATTERNS`, and `src/design-system/ux-rules.ts:73-77`
  records why the token set is narrow.
- The falsifier outcome is recorded: the pre-fix snapshot run produced 10
  intended findings and 0 unintended matches — a 0% baseline false-positive rate
  against the `<= 20%` threshold (target 0) — after narrowing
  `your own GitHub App` to `your own GitHub App review`; the integrated tree
  reports 0 findings across the four new rules.
- Screen-reader and hover users still receive the full Credits unit and the
  unlimited / own-bot distinction; tenant surfaces never render RP, and
  `BotDetailPage` metric bands keep their existing standalone format.
