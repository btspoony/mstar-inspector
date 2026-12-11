-- 0165_review_input_chunk_manifests.sql — the prepared review input becomes a
-- content-addressed manifest plus fixed-size chunks, so an unchanged prefix is
-- reused and the sandbox can download and reassemble it itself.
--
-- APPEND-ONLY: the legacy whole-object keys (`review-input/<attempt>/<uuid>`) and
-- their `review_input_claims` rows keep working unchanged. Manifests live under
-- their own prefix (`review-input-manifests/...`) and chunks under
-- `review-input-chunks/<sha256>`, so no reader has to guess which shape a
-- pointer names. No column is dropped and no table is rebuilt.
CREATE TABLE review_input_chunks (
  object_key TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_ms INTEGER NOT NULL
);

-- The orphan sweep walks chunk rows by age for its bounded pages.
CREATE INDEX idx_review_input_chunks_created ON review_input_chunks (created_ms, object_key);

-- One manifest's ordered chunk references. The PRIMARY KEY is the ordinal, not
-- the chunk key: the same bytes may appear at several ordinals.
CREATE TABLE review_input_manifest_chunks (
  manifest_key TEXT NOT NULL,
  chunk_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (manifest_key, ordinal)
);

-- Release and GC ask "is this chunk still referenced?" by chunk key.
CREATE INDEX idx_review_input_manifest_chunks_chunk
  ON review_input_manifest_chunks (chunk_key);

-- Per-publication chunk claims. A shared chunk can have many concurrent
-- publishers, so the claim is keyed by (chunk, owner) rather than by chunk.
CREATE TABLE review_input_chunk_claims (
  chunk_key TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (chunk_key, owner_key)
);

CREATE INDEX idx_review_input_chunk_claims_created
  ON review_input_chunk_claims (created_ms, chunk_key, owner_key);

-- A deletion lock excludes publishers while the GC owns the chunk, so a chunk
-- a later manifest would reuse can never be deleted underneath it.
CREATE TABLE review_input_chunk_deletions (
  chunk_key TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL
);
