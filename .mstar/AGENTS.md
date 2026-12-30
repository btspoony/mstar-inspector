# AGENTS.md — `.mstar/` (harness layer)

Morning Star harness subtree rules. Root `AGENTS.md` keeps repo-level long-term constraints only; this file is the harness SSOT.

## Paths

Directory layout is declared in root `.mstarc` (`[config]`) — single source of truth; do not duplicate it here. Tracked results are `AGENTS.md`, `.agents/knowledge/**`, `.agents/adr/**`, `.agents/decisions/**`, `.agents/skills/**`, `docs/specs/**`; everything else under `.mstar/` is gitignored process data. `workflows/` is created by engine writers on demand — never pre-create; `notes/` and `reviews/` are created by `mstar harness init` and writers.

`{KNOWLEDGE_DIR}` holds captured engineering experience and reusable patterns. Before implement, review or planning work, read the entries whose area matches the task; documents are discovered by path and frontmatter (`listDocuments` / `getDocument`), not through a README index.

## Content Boundaries

- `docs/` — human docs (install, contributing). Never process artifacts.
- `{KNOWLEDGE_DIR}` — engineering experience: captured solutions and reusable patterns.
- `{SPECS_DIR}` — current state: frozen specs.
- `{ADR_DIR}` — one decision with its alternatives.
- `{DECISIONS_DIR}` — normative principles, subsystem goals, autonomy tiers, and boundary precedents.
- `{PLAN_DIR}` — main plans + durable gate summaries only. QC/QA raw reports go to `{SDD_DIR}/review/`, not here.
- `{ITERATION_DIR}` — iteration packages (compass + guides).
- `{NOTES_DIR}` — dated local notes (research, handoffs); gitignored, no DB, schema or gate.

## State & Gates

- State machine: `Todo → InProgress → InReview → Done | Blocked`.
- **`Done` may be set only by the primary PM.** Implement roles stop at `InReview`.
- Open findings SSOT: the repository issue store (`collaboration.db` under `local`/`mirror`, the bound provider under `remote`). Plan files hold no residual state.
- Never `git add` process artifacts (`plans/`, `iterations/`, `sdd/`, `workflows/`, `reviews/`, `notes/`, `store.db`).

## Escalation

Conflicts between this file and skills resolve to `mstar-harness-core`; user instruction overrides all.
