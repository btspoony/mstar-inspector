---
module: console settings — unified .pn SettingsCard grammar, review-history rows and inline shared badges
date: 2026-12-29
problem_type: best_practice
category: best-practices
severity: medium
applies_when:
  - A settings surface mixes FlowSection, GroupCard/ListRow and card containers on one page
  - A review-history list renders verdicts, severity counts and model attribution in one glued line
  - A shared/owned distinction is shown as a dedicated table column instead of an inline badge
tags:
  - design-system
  - settings-card
  - review-history
  - shared-badge
  - visual-parity
related_components:
  - src/design-system/patterns/settings-card.tsx
  - src/spa/pages/WorkspaceSettingsPage.tsx
  - src/spa/pages/MembersPage.tsx
  - src/spa/pages/PullRequestDetail.tsx
---

# Unified settings card and row grammar

## Context

Workspace settings, repository settings and bot configuration had drifted into
five container languages: rounded `.pn` cards, borderless `FlowSection` blocks,
`GroupCard` + `ListRow` pseudo-tables, bare `SettingsRow` lines floating on the
page surface, and standalone danger rows. The same drift appeared on the PR
detail review history (missing horizontal padding, glued severity counts,
duplicated `b<N>-` attribution, fixed-width centered timestamps) and on shared
bot badges (raw `bot_scope` text and a redundant Sharing column).

## Rule

- **One surface per settings page.** Every logical group on a settings page
  renders inside `SettingsCard` (`data-slot="settings-card"`): `--surface-card`
  fill, 1px `--border-subtle` (danger: `--tone-danger-border`), container
  radius, header band `px-5 py-3.5` with bottom hairline, body `p-0` when
  `flush` (edge-to-edge `DataTable` or `SettingsRow` list) or `px-5 py-4`
  otherwise. Never mix `FlowSection`, `GroupCard`/`ListRow` and `SettingsCard`
  on the same settings page.
- **Rows own their inset.** `SettingsRow` carries `px-5 py-3.5` (mobile
  `max-sm:px-3.5 max-sm:py-3`) and a bottom hairline; place rows in a `flush`
  `SettingsCard` so the divider spans the card width. `DataTable` inside a
  flush card passes `bare` to drop its own outer border and radius.
- **Review history rows.** `<li>` uses `px-4 py-3.5`. Row 1 holds the round chip,
  verdict `StatusBadge` and severity counts in a `gap-x-2` flex row (no `·`
  separators). Row 2 holds the commit link, deduplicated attribution (strip a
  synthetic `^b\d+-` prefix and collapse equal model/provider pairs) and
  duration. The right side holds the score chip and a right-aligned relative
  timestamp (`text-right`, no fixed width / `justify-center`).
- **Shared bots.** Show one soft accent `StatusBadge` (`tone="accent"
  strength="soft"`, label `共享` / `Shared`) inline beside the bot name in the
  bot list and per-bot insights. Drop the Sharing column, the raw `bot_scope`
  line and the `Not shared` tag; keep archived and lock badges inline beside the
  name. Bot detail tabs do not need a second config-toggle button beside the
  tab list.

## Verification

- Source/DOM contract test: `tests/spa/settings-and-ui-unification-prototype.test.tsx`.
- Design-system gates: `bun scripts/design-system-check.ts`,
  `bun scripts/build-design-preview.tsx --check`, `mstar lint . --type design-md`.
- Tracked prototype and machine fixture:
  `src/design-system/prototypes/settings-and-ui-unification.{html,fixture.json}`.
