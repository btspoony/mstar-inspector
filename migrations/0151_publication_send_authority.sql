-- 0151_publication_send_authority.sql — the pre-send AUTHORIZATION and the
-- adoption CANDIDATE are independent durable facts (recovery §4/§5).
--
-- `action_success` could carry only one of them, so recording an adoption
-- candidate ('adopted') destroyed the create authorization ('republished'). A
-- proof write that then failed, or a crash after the candidate, left the
-- publication unable to claim the comment its own authorized create had left
-- behind. Two additive columns keep both facts:
--
--   send_authorized_ms    written by the ONE transition that grants a send
--                         right (`authorizePublicationRepublish`), cleared by a
--                         refund that proves nothing was dispatched and by a
--                         fresh certificate. A create that lost its response
--                         may adopt the comment it left behind only while this
--                         fact stands.
--   adoption_candidate_ms written when discovery observed the exact
--                         publication but proof is not yet local. It never
--                         overwrites the authorization fact.
--
-- The apply completion lands `adopted` from the candidate and `republished`
-- from the authorization outcome.

ALTER TABLE review_publications ADD COLUMN send_authorized_ms INTEGER NULL;

ALTER TABLE review_publications ADD COLUMN adoption_candidate_ms INTEGER NULL;

-- Backfill ONLY the states the single-column era PROVES. Before this
-- migration `republished` was written by the send authorization and nothing
-- else wrote it before proof, so `republished` + no proof + a stored
-- certificate is exactly the pre-send authorization.
--
-- `adopted` is NOT evidence of a send: the old candidate write REPLACED the
-- authorization, so those rows cannot be reconstructed. They keep
-- `send_authorized_ms` NULL and must re-earn the right from a fresh,
-- authorizing certificate — a migrated row is never granted a claim it cannot
-- prove.
UPDATE review_publications
   SET send_authorized_ms = COALESCE(action_ms, action_evidence_ms, updated_ms)
 WHERE action_success = 'republished'
   AND proof_json IS NULL
   AND action_evidence_digest IS NOT NULL
   AND send_authorized_ms IS NULL;

-- An 'adopted' outcome without proof is the adoption candidate itself: a
-- separate fact, recorded as such, never promoted into a send authorization.
UPDATE review_publications
   SET adoption_candidate_ms = COALESCE(action_ms, updated_ms)
 WHERE action_success = 'adopted'
   AND proof_json IS NULL
   AND adoption_candidate_ms IS NULL;
