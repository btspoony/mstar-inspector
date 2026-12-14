/**
 * The ONE definition of "the attempt's Check concluded under remote
 * observation": the attempt's frozen `(attempt_key, generation)` pair joined to
 * a terminal `review_checks` row whose recovery state proves a remote
 * observation. `terminal_ms` alone is not proof — `markCheckLocalError` and
 * `parkCheckCorrection` also set it, with `recovery_state = 'local-error'`.
 *
 * Settlement and post-deadline succession both read this fact (as the
 * settlement's `check` effect and as the hard-stop proof). They live in
 * different modules, so the fragment lives in this leaf module — no imports —
 * and both bind their own handoff alias. A proof-policy change now reaches both
 * readers or neither.
 */

/**
 * The recovery states a remote observation leaves behind. `done` is a confirmed
 * conclusion; `remote-unconfirmed` is one no local send could confirm but the
 * remote side did. Both are conclusions, so both are proof.
 */
export const REMOTE_OBSERVED_RECOVERY_STATES = ["done", "remote-unconfirmed"] as const;

/** The same set as a SQL `IN` list, quoted from the constant above. */
export const REMOTE_OBSERVED_STATES_SQL = REMOTE_OBSERVED_RECOVERY_STATES.map((state) => `'${state}'`).join(",");

/**
 * `handoffAlias` names the relation carrying `attempt_id` in the enclosing
 * statement (`review_attempt_handoffs` for settlement, the outer row alias for
 * succession).
 */
export function remoteObservedCheckPairSql(handoffAlias: string): string {
  return `EXISTS (
  SELECT 1 FROM review_launches l
    JOIN review_checks c
      ON c.attempt_key = l.attempt_key AND c.generation = l.attempt_generation
   WHERE l.attempt_id = ${handoffAlias}.attempt_id
     AND c.terminal_ms IS NOT NULL
     AND c.recovery_state IN (${REMOTE_OBSERVED_STATES_SQL})
)`;
}
