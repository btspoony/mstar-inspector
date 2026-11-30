-- 0131_installation_repo_claims.sql — a repository's claiming workspace.
--
-- One row per (App, repository) says which workspace owns that repository's
-- review work. The PRIMARY KEY is `(app_id, repo_id)`, not
-- `(installation_id, repo_id)`: a repository keeps one owner even when GitHub
-- moves it between two installations of the same App, and it matches
-- `review_targets_app_repo_unique`, so a claim and a review target agree on
-- what "one owner" means. `installation_id` is an attribute the enforcement
-- walk filters by, never part of the identity.
--
-- No foreign key to `github_app_installations`: a browser reaches setup before
-- the `installation` webhook writes that row, and the claim must not depend on
-- that delivery having landed. The route proves the installation through the
-- App-JWT probe; the webhook's own upsert stays idempotent on
-- `(app_id, installation_id)`.
--
-- `repo_owner`/`repo_name` are the names GitHub reported at claim time — the
-- result page and refusals print them; `repo_id` is the identity and survives a
-- rename. `claimed_by` is the `users.id` of the manager who claimed, and
-- `claimed_at` comes from the caller's single clock read so every row of one
-- batch carries one instant.
--
-- `workspace_id, app_id` is the index every read of a workspace's claims
-- leads with (`listRepoClaimInstallations`, `listWorkspaceRepoClaimIds`, the
-- enforcement predicate); `installation_id` alone answers a result page.
--
-- Additive: a database that has not applied this file simply has no repo
-- claims. No backfill — existing installation-wide claims stay in
-- `github_app_installations.bound_workspace_id` and are read, never copied.
--
-- Must apply AFTER 0130.

CREATE TABLE installation_repo_claims (
  app_id          TEXT    NOT NULL REFERENCES github_apps(id),
  installation_id INTEGER NOT NULL,
  repo_id         INTEGER NOT NULL,
  workspace_id    TEXT    NOT NULL REFERENCES workspaces(id),
  repo_owner      TEXT    NOT NULL,
  repo_name       TEXT    NOT NULL,
  claimed_by      TEXT    NOT NULL REFERENCES users(id),
  claimed_at      TEXT    NOT NULL,
  PRIMARY KEY (app_id, repo_id)
);

CREATE INDEX idx_installation_repo_claims_workspace
  ON installation_repo_claims(workspace_id, app_id);

CREATE INDEX idx_installation_repo_claims_installation
  ON installation_repo_claims(installation_id);
