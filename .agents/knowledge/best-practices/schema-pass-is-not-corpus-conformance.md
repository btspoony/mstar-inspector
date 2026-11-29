---
module: knowledge corpus — frontmatter schema check, category mapping and catalog completeness
date: 2026-11-29
problem_type: best_practice
category: best-practices
severity: medium
applies_when:
  - A corpus-wide pass brings every knowledge document to a passing schema check
  - A document's directory and its declared problem_type disagree
  - A validator's suggested fix is read as an instruction
  - An audit asks whether a knowledge corpus is conformant
tags:
  - knowledge-corpus
  - frontmatter
  - validation-scope
  - category-mapping
  - catalog-completeness
  - audit-technique
---

# A passing schema check is not corpus conformance

## Context

A knowledge document's frontmatter is checked one document at a time:

```
mstar compound validate .agents/knowledge/<category>/<slug>.md
```

The check compares the fields the schema declares against each other: required fields present, enum membership, `date` shape, and `category` agreeing with the directory that `problem_type` maps to. That is the whole of it.

Three corpus facts live outside that answer, and each is invisible in the place people look for problems — the checker's output:

- a key the schema never declares,
- a document filed in a directory its `category` does not name,
- a document with no catalog row after it moved.

A corpus can therefore return `ok:true` for every document while carrying all three. "All documents validate" is a true sentence about field agreement and a false one about conformance.

## Guidance

**Read `ok:true` as "the declared fields agree with each other", and keep placement, key set and registration as your own audit obligations.**

1. **Undeclared keys pass.** The schema declares fields; it never closes the document to others. A corpus convention key such as `topic:` survives in dozens of documents that all validate. A key that no category declares may be residue, may be a second convention that grew without a decision — either way the checker has no opinion, so nothing in the run distinguishes the two.

2. **Placement is not checked.** `category` is compared to `problem_type`, field to field, never to the file's parent directory. A document sitting in `best-practices/` and declaring `category: architecture-patterns` validates clean, and the corpus-wide completeness run reports no placement violation for it either. Placement is one-to-one: the mapping says `architecture_pattern` lives in `architecture-patterns/`, so a `category` value that disagrees with its directory is wrong regardless of what the pair says about itself.

3. **A misfiled document is moved, not retyped.** Two repairs silence the same `compound.schema.category-mismatch`:
   - the checker's own `fix` text, which rewrites the field — `set category: architecture-patterns`;
   - moving the file to the directory the type names.

   Applied in place, the first produces a document that passes while still sitting in the wrong directory — the field now follows the file it is supposed to describe, and the next reader finds an architecture pattern under best practices. Retyping `problem_type` to whatever the directory implies is worse: it downgrades the document's own claim, because the type was chosen by whoever knew the content and the directory is only where the file ended up. The move is the repair; the field edit is half of it.

4. **Completeness is a separate, path-keyed query.** Adding `--knowledge-dir <configured root>` swaps in a catalog-completeness assertion: every document body under the root has a catalog row. It accepts only the configured knowledge root — a subdirectory or another directory answers `compound.catalog.knowledge-dir-mismatch`, because completeness is a store query about the configured root's registered paths. Path-keyed means a document that moves without its row being re-registered is reported missing at its new path and nowhere else, so run this variant after any category move.

5. **There is no corpus-wide invocation.** `docPath` is a required single file, and `--knowledge-dir` only names the root the completeness query is evaluated against — neither turns the command into a corpus pass. Passing the directory as the positional argument fails as `EISDIR: illegal operation on a directory, read`: a raw filesystem error, with a recovery line that says to correct "the reported problem", which reads like a broken corpus rather than a wrong argument. To check a corpus, loop over files.

## Why This Matters

A green run ends the question people actually ask — "is the corpus valid?" — and the three facts it leaves out are exactly the ones bulk editing perturbs: keys accumulate, files get moved between categories, registry rows are keyed by path. All three survive a review that runs the checker, because the checker's output is the only corpus view the review looks at.

The dangerous ordering is the field repair in step 3: it is the moment a document's claim is quietly made to match its accident of filing. Correcting the directory instead costs one `git mv` and keeps the document honest about what it is.

## When to Apply

- A pass that aims to bring a whole knowledge corpus to passing frontmatter.
- Moving a document between categories, or deciding what a `category` mismatch means.
- Judging a corpus after a bulk edit, before claiming it is conformant.
- Treating any validator's `fix` field as an instruction.

## Examples

### A document that belongs to another category

```
# Before: content is an architecture argument, filed under best practices
.agents/knowledge/best-practices/<slug>.md
problem_type: architecture_pattern
category: best-practices
```

The checker refuses the pair with `compound.schema.category-mismatch`. Its suggested fix sets `category: architecture-patterns`, which validates — and leaves an architecture pattern in `best-practices/`.

```
# After: the file follows the claim
.agents/knowledge/architecture-patterns/<slug>.md
problem_type: architecture_pattern
category: architecture-patterns
```

### The audit the checker does not run

```
# 1. frontmatter keys actually in use — compare against the declared set
awk 'FNR==1{inf=($0=="---"); next} inf && $0=="---"{inf=0; next}
     inf && /^[a-z_]+:/{sub(/:.*/,""); print}' \
  .agents/knowledge/*/*.md | sort | uniq -c

# 2. directory vs the category it declares (silence means placement agrees)
for f in .agents/knowledge/*/*.md; do
  printf '%s %s\n' "$(basename "$(dirname "$f")")" "$(grep -m1 '^category:' "$f" | cut -d' ' -f2-)"
done | awk '$1 != $2'

# 3. documents with no catalog row (reports every violation, not just the first)
mstar compound validate .agents/knowledge/<category>/<slug>.md --knowledge-dir .agents/knowledge
```
