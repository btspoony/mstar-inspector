---
module: console quota versions — per-plan ceiling maps and their readers
date: 2026-11-29
problem_type: best_practice
category: best-practices
severity: high
applies_when:
  - A payload carries a per-entity map whose key set is itself a statement of coverage
  - A display layer renders a value from that map beside a notice derived from the same coverage decision
  - A null value already has a meaning of its own, distinct from "no entry"
  - A message template carries a unit or fixed grammar and a caller wants it for a state that has no value
tags:
  - entitlement
  - key-presence
  - null-semantics
  - own-key
  - wire-contract
  - display-parity
related_components:
  - src/admin/quota-versions.ts
  - src/spa/admin/QuotaVersionsPage.tsx
---

# An absent key is not a null limit

## Context

A quota version's payload carries one monthly ceiling per plan:

```jsonc
{ "effectiveFrom": "…", "monthlyRp": { "pro": 200000, "team": null } }
```

Two different facts live in that object, and only one of them is a value:

- **The key set** says which plans the version covers. A plan with no own key is not covered by this version; reviews on it are refused.
- **The value** says what the ceiling is, where `null` means unlimited — the repo's nullable-limit contract, argued in `best-practices/nullable-entitlement-limits.md`.

So every plan has one of three states: `absent`, `null`, `number`. A reader that treats the map as two-state merges two of them and reports a fact the authority never stated.

## Guidance

**Ask the key set and the value two different questions, and never with an operator that merges them.**

1. **Coverage is an own-key test.** `Object.hasOwn(map, plan.id)` — the same predicate the server uses to decide coverage — answers covered or not.
2. **The ceiling is read only after the plan is known to be covered.** There, and only there, `map[plan.id] ?? unlimited` spells an explicit `null`; it is unreachable for a key that is not present.

`??` is the wrong operator for the coverage question because distinguishing `undefined` from `null` is its entire purpose: `undefined` is "no key", `null` is "key present, no limit". Used as a defaulting operator it erases exactly the distinction the payload is carrying.

No payload change is needed to fix this. Absence already says "uncovered"; only the reader was wrong. A `covered: boolean` beside the ceiling would be a second source of truth for a fact the key set already states.

Two neighbouring shapes of the same mistake:

- **`plan.id in map` is not an own-key test.** `in` walks the prototype chain, so `constructor`, `toString`, or any other `Object.prototype` member reads as covered. A plan catalogue keyed by ids the operator supplies can contain such an id: the authority refuses it while the display promises a ceiling. The display and the authority must test key presence the same way, or they disagree on the inputs no fixture happens to use.
- **A coverage statement does not go through a template that appends a unit.** `"{plan}: {ceiling} RP monthly"` renders `Pro: not covered by this version RP monthly` when the uncovered branch reuses it. The unit belongs to a number. Give the uncovered state its own whole sentence and keep the unit-bearing template for the numeric and unlimited branches.

## Why This Matters

Both layers answer one question, so their disagreement is not cosmetic. The coverage notice above the table says reviews on an uncovered plan are refused; a details line below it that names a ceiling makes the page contradict itself, and the operator has no way to tell which line the server will honour. A defaulted ceiling is worse than a missing one, because "unlimited" is the answer with the largest blast radius.

Prototype-chain reads fail the same way and rarer: no ordinary plan id is `constructor`, so the defect ships green through every fixture built from realistic ids and surfaces only once someone registers a plan whose id collides with an inherited member — by which time the display has been trusted for a release.

A unit glued onto a coverage sentence is the same error at the copy layer: the template encodes "this is a quantity", and the caller hands it something that is not.

## When to Apply

- A payload carries a per-entity map where the key set is itself a statement — covered plans, granted features, enabled providers, declared routes.
- A display layer renders a value from that map next to a notice derived from the same coverage decision.
- A `null` value already means something of its own, distinct from "no entry": unlimited, inherit, not set.
- A message template carries a unit or a fixed grammar, and a caller wants to reuse it for a state that has no value.

## Examples

### Before

```ts
const ceiling = row.monthlyRp[plan.id] ?? t(locale, "admin.quotaVersions.detailsUnlimited");
// an uncovered plan now reads "unlimited", contradicting the coverage notice

const covered = plan.id in row.monthlyRp;
// walks Object.prototype: a plan called "constructor" reads as covered

t(locale, "admin.quotaVersions.detailsCeiling", { plan: plan.name, ceiling });
// "Pro: not covered by this version RP monthly"
```

### After

```ts
const covered = Object.hasOwn(row.monthlyRp, plan.id); // the server's own predicate
return covered
  ? t(locale, "admin.quotaVersions.detailsCeiling", {
      plan: plan.name,
      ceiling: row.monthlyRp[plan.id] ?? t(locale, "admin.quotaVersions.detailsUnlimited"),
    })
  : t(locale, "admin.quotaVersions.detailsNotCovered", { plan: plan.name }); // whole sentence, no unit
```

### The assertion that proves it

A regression test has to render an uncovered plan and assert the uncovered sentence, then assert the ceiling sentence with its unit is **absent** — not merely that some other text appeared. Assert on the exact string the wrong branch produced (`Pro: not covered by this version RP monthly`). A negative assertion that forbids a shape the wrong branch never emits passes on the broken code, which is the same defect one layer down.
