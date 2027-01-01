-- Migration 0128 — auth_credentials.recovery_generation
-- Hosted Backup v2. Contract: ../hosted-backup-contract.md §4, §6.
--
-- How many recoveries the person has finished. Access and handoff tokens carry
-- the number they were issued under and are refused once it has moved on; a
-- sign-in that was checked against the old passphrase opens nothing after it.
--
-- Additive: a token from before this migration carries no number and counts as
-- 0, which is where every person starts. After a rollback the old code ignores
-- both the column and the claim.

ALTER TABLE auth_credentials
  ADD COLUMN recovery_generation integer NOT NULL DEFAULT 0;
