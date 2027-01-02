## ADDED Requirements

### Requirement: A browser session is unchangeable and its start is recorded

Every browser session insert SHALL write an issuance record with the session's identifier, user, tenant and expiry, in the same transaction. This holds for every way to sign in. The database SHALL refuse a change to a session's user, tenant, digests, creation time, sign-in time, expiry or lineage by every role except the schema owner, whatever rights that role holds. Its revocation time SHALL change only from empty. Deleting an older session SHALL clear the newer session's reference to it.

#### Scenario: A person signs in

- **WHEN** the web app creates a browser session by any sign-in method
- **THEN** the issuance log gains one record of kind `browser_session` that names the session, its user, its tenant and its expiry
- **AND** the record holds no digest, email or address

#### Scenario: A session is re-pointed to another person

- **WHEN** the web app's role changes a session's user, tenant, digest or expiry
- **THEN** the database refuses the statement and the session is unchanged

#### Scenario: A revoked session is revived

- **WHEN** the web app's role clears or changes a revocation time that is already set
- **THEN** the database refuses the statement

#### Scenario: A session is used, checked and ended

- **WHEN** the web app records a factor check, a missed try or a sign-in check, or revokes or deletes a session
- **THEN** the statement succeeds as before
- **AND** the session's issuance record stays until 90 days after the session's expiry
