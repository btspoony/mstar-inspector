---
status: active
principles: [P7, P4]
subsystems: [dashboard-spa-design-system]
reconsider_trigger: "Measured usability evidence shows a fixed small control set no longer needs search, or an Owner-approved redesign explicitly retires the affected settings split."
source_type: owner-decision
---

# Searchable selectors and Default-Omit console UI

## Ruling

Large repository and bot selectors, including Insights filters, use searchable selection rather than plain dropdowns. Preserve the Review/Repository settings distinction and the Bot/App shared-status section splits. Interface descriptions follow Default-Omit: retain only non-obvious consequences, permission boundaries, inheritance or activation rules, unit/time scope, and action prerequisites.

## Context

Tenant option sets grow without a UI-sized bound, and ownership or sharing changes what a control means. Flattening those distinctions into a generic filter or adding repeated descriptive copy makes the console harder to scan and easier to misread.

## Counter-example

Tiny fixed enums may use segmented controls or radio groups. Explanatory copy stays when removing it has caused repeated confusion or would hide a costly consequence.

## Evidence

- `DESIGN.md` § Typography and § List page.
- `.agents/adr/implemented/architecture/2026-11-27-app-installed-face-and-bot-navigation.md` § Two origins, two faces.
- `src/spa/components/SearchableCombobox.tsx`.
- `docs/specs/feature/repository-surface.md` § Two-tier review settings.
