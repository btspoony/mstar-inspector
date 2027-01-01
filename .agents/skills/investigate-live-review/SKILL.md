---
name: investigate-live-review
description: Use when a pull request on a deployed mstar-inspector staging or production environment shows a failed, stuck or missing "mstar-inspector review" check and one specific PR head must be explained from GitHub, Workflow history, D1 attempt rows, Workers Logs, Queues and Containers. Read-only diagnosis; not for local runs, code changes, deploys or retries.
sync_commit: "2f5a6faeafeb4a6f75194e0af90fab5dd112959c"
---

# Investigate Live Review

Explain one live review attempt on one PR head, read-only, from exactly two inputs: an environment (`staging` or `production`) and one GitHub pull request URL. The output is an evidence chain, a diagnosis with a confidence level, the alternatives it rules out, and what evidence is missing.

There are two routes, and the first phase decides which one applies:

- **bound** — the selected Check binds to exactly one launch row, so a Workflow instance id exists. Phases 2 to 7 apply.
- **admission-only** — no Check binds, or no launch was claimed. Phase 3b ends the investigation with an admission report; Phases 3, 4 and 7 are out of scope.

## Load Order

Load before the first cloud or GitHub read of a reported live review failure, when both inputs are at hand. Do not load for local `wrangler dev` runs, for authoring or repairing the review pipeline, or when the PR's review check already passed.

Read these once, before the phases. They are the operational SSOT: the runbook owns permissions, retention windows, saved queries and resource navigation, and this body owns only the read order, the correlation rules and the stops.

- `docs/deploy.md` § Cloudflare-native review log access (read-only runbook).
- `docs/specs/architecture/ai-dense-review-logging.md` § Event catalog, § Correlation, § Storage, § Retention, § Read path.
- `references/phases-and-queries.md` — open at Phase 0 and keep beside every phase for the environment table, incident window, exact commands, SQL and `jq` projection.
- `references/branches-and-reports.md` — open when choosing a failure branch or stop rule, when applying the full Decision Rules, and when writing either report template.

Then run the phases in order. Every command in the references is a read; nothing here retries, repairs, resumes, replays or deploys.

## Workflow

Run **G1** and **G2** before any GitHub or Cloudflare call; a failure ends the investigation with a rejected-input report, no query made and no partial environment assumed.

- **G1 — environment is a closed set.** The value must be literally `staging` or `production`; `prod`, `prd`, `dev`, `preview`, a hostname, a workspace name or an empty value is rejected as `unsupported environment "<value>"` naming the two supported values, and an alias is never mapped onto a supported value.
- **G2 — the PR URL is canonical.** Accept only `https://github.com/<owner>/<repo>/pull/<number>` with an optional single suffix (`/files`, `/commits`, `/checks`) and optional query/fragment; otherwise reject before any read naming only the failing category, never repeat the rejected string, and rebuild `PR_CANONICAL` for every `gh` call (full grammar: `references/phases-and-queries.md` § Phase 0).
- **G3 — one head.** `HEAD` (`headRefOid`) is the only head this investigation may use; a fact whose `head_sha` is not `HEAD` belongs to a different attempt and is never evidence about this head's review.
- **G4 — classify before selecting.** Classify candidates against this environment's D1 and this PR; an unparsable `external_id` is dropped, only **eligible** candidates may be selected, and a partial page selects only the newest observed eligible run.
- **G5 — the selected row's identities all agree.** `id`, `generation`, `external_id`, `owner`/`repo`/`pr_number` and `check_run_id` must agree with the parsed id and the run; any disagreement stops with its named reason (`check-id-mismatch`, `generation-mismatch`, `scope-mismatch`, `check-run-id-mismatch`).
- **G6 — exactly one launch row.** One row binds `ATTEMPT` to the **bound** route; zero rows take the **admission-only route** at Phase 3b; two rows stop with `Unconfirmed`, never picking one.
- **G7 — one chain.** Every later fact carries the bound `attempt_id` or a head-scoped handoff `delivery_key`; a second attempt on the same head or a Check for another head is a second chain, labelled and kept out of the diagnosis.

## Phases

- **Phase 0 — Validate inputs and freeze the environment.** Freeze the environment table and the incident window; render `wrangler.local.jsonc` (`scripts/render-wrangler-config.ts`) before the first cloud read and run every D1 statement through the documented `wrangler d1 execute` form. Open `references/phases-and-queries.md` § Phase 0.
- **Phase 1 — Anchor the head and classify Check candidates.** Run the two GitHub reads, apply G3–G5 with the bounded `review_checks` lookup, and select only eligible candidates. § Phase 1.
- **Phase 2 — Bind the selected Check to one execution.** Probe `review_launches` with `LIMIT 2` and apply G6–G7; SQL in § Phase 2.
- **Phase 3 — Workflow instance history (bound route).** The `jq` projection in § Phase 3 is the whole disclosure boundary; its failure class comes from the redacted D1 boundary facts.
- **Phase 3b — Admission-only route.** Prove admission with the head-scoped handoff and its consumer chronology, write the **admission report** and stop; no publication exists to close, so Phases 3, 4 and 7 are out of scope. § Phase 3b.
- **Phase 4 — Canonical D1 chronology (bound route).** Count, read the forward page, then the reverse terminal window; the sweep is explicitly partial. § Phase 4.
- **Phase 5 — Workers Logs projection (supplemental).** Bound the emission-time search to the retention window, capped at 200 rows; no retained overlap marks the surface unavailable. § Phase 5.
- **Phase 6 — Queue and Container evidence (supplemental, bound route, only where a gap remains).** `wrangler tail` is not historical evidence. § Phase 6.
- **Phase 7 — Close the state chain (bound route).** Run the publication, failure and delivery reads and close Check and handoff values. § Phase 7.

## Decision Rules

The full rules are in `references/branches-and-reports.md` § Decision Rules and bind every phase: read-only closed command set; one environment, head, selected run and route per report; a terminal launch is not an execution proof; one bounded D1 read budget; bounded reads and previews; command shapes from the CLI's own help; D1/Workflow evidence hierarchy; unknown stays unknown; no root cause by string; redaction; and reporting only what the read returned with `[INFERENCE]` on anything inferred. No repair is executed and no next step is a retry, resume, replay or deploy.

## Evidence

A correct investigation ends with one of the two reports in `references/branches-and-reports.md` § Evidence, in the stated order, with the route named first: the **bound report** (header, correlation, timeline, diagnosis, rejected alternatives, missing evidence, next read-only steps) or the **admission report**. State the retention bounds from the runbook whenever they bound a conclusion.

## References

| When | Open |
|---|---|
| Any investigation from Phase 0: environment table, incident window, exact SQL, `jq` projection and phase notes | `references/phases-and-queries.md` |
| Choosing a failure branch, applying a stop rule, the full Decision Rules, or writing either report template | `references/branches-and-reports.md` |
| Permissions, saved queries, monitors, retention or resource navigation need the full form | `docs/deploy.md` § Cloudflare-native review log access (read-only runbook) |
| An event name, `data` field, source or cut kind needs its definition | `docs/specs/architecture/ai-dense-review-logging.md` § Event catalog |
| A specific log emit point must be classified, or an excluded live-tail line must be confirmed as excluded | `docs/specs/architecture/ai-dense-review-logging-emit-points.md` |
| A column's exact type, check constraint or index is in question | `migrations/0140_review_attempt_events.sql`, `0021_review_checks.sql`, `0082_review_launches.sql`, `0083_review_route_handoffs.sql`, `0020_finding_lifecycle.sql`, `0010_review_failures.sql`, `0106_review_failures_error_code.sql`, `0011_webhook_deliveries.sql`, `0043_webhook_delivery_repository.sql` |
| The paid pipeline's own budget, retry and model rules bear on the failure | `docs/specs/architecture/review-budget.md` |
