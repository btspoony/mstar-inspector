-- 0144_publication_send_authority.sql — the pre-send AUTHORIZATION and the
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

-- Conservative backfill from the single-column era: a pending terminal
-- candidate proves this certificate was authorized (a create was sent), and an
-- 'adopted' outcome is an adoption candidate.
UPDATE review_publications
   SET send_authorized_ms = action_evidence_ms
 WHERE action_success IS NOT NULL AND send_authorized_ms IS NULL;

UPDATE review_publications
   SET adoption_candidate_ms = updated_ms
 WHERE action_success = 'adopted' AND adoption_candidate_ms IS NULL;
