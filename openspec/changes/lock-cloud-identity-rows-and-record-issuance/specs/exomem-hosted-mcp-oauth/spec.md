## ADDED Requirements

### Requirement: OAuth identity fields are unchangeable once written

The database SHALL refuse every change to an identity field of an OAuth grant, token family, access token, refresh token or client, and to a tenant's owner. A revocation time and a consumption time SHALL change only from empty to a time. The database SHALL refuse a delete of a grant, client, tenant or user. Each refusal SHALL hold for every role except the schema owner, whatever rights that role holds.

#### Scenario: A grant is re-pointed

- **WHEN** a statement changes a grant's tenant, user, client or resource
- **THEN** the database refuses the statement and the grant is unchanged

#### Scenario: A conflicting insert tries to re-point a grant

- **WHEN** a grant insert meets an existing live grant and its conflict action sets an identity field
- **THEN** the database refuses the statement

#### Scenario: A token row is rewritten

- **WHEN** a statement changes an access token's digest, grant, token family, client, resource, scopes or expiry
- **THEN** the database refuses the statement
- **AND** the same holds for a refresh token's digest, token family, parent or expiry

#### Scenario: A token family is moved or extended

- **WHEN** a statement changes a token family's grant, client or expiry
- **THEN** the database refuses the statement

#### Scenario: A column outside the changeable list is changed

- **WHEN** a statement changes any column of a grant, token family, access token or refresh token that no flow changes, such as its reviewer or candidate reference
- **THEN** the database refuses the statement

#### Scenario: A revocation is undone

- **WHEN** a statement clears or moves a revocation time that is already set on a grant, token family or access token
- **THEN** the database refuses the statement
- **AND** the same holds for a refresh token's consumption time

#### Scenario: A tenant's owner or a client's identifier is changed

- **WHEN** a statement changes a tenant's owner or a client's identifier
- **THEN** the database refuses the statement

#### Scenario: An identity row is deleted

- **WHEN** the web app's role deletes a grant, client, tenant or user, or truncates one of those tables
- **THEN** the database refuses the statement

#### Scenario: The web app's role holds wider rights than the grants script gives

- **WHEN** an earlier grants script has given the web app's role update and delete on every table
- **THEN** the database still refuses each change and each delete above

#### Scenario: A temporary table shadows a name

- **WHEN** the web app's role creates a temporary table with the name of one of these tables and then tries a change above
- **THEN** the database still refuses the change

#### Scenario: A legitimate flow changes a row

- **WHEN** a flow revokes a live grant, renews a grant's consent, stores an owner's app context, or consumes a refresh token
- **THEN** the statement succeeds

#### Scenario: The schema owner or a foreign-key action changes a row

- **WHEN** the schema owner repairs a row, or a foreign-key action clears a reference or removes a token with its token family
- **THEN** the statement succeeds

#### Scenario: Nothing turns the refusals off

- **WHEN** the migration and the grants script have applied
- **THEN** the refusals are in force
- **AND** no setting, job input or stored value turns them off

### Requirement: The web app's database role holds only the OAuth rights its flows need

The web app's database role SHALL hold update rights only on the columns its flows change. It SHALL hold no delete right on grants, clients, tenants or users. The grants script SHALL apply these rights on every run, and a second run SHALL change nothing. The gateway's and the controller's rights on these tables SHALL stay as they were.

#### Scenario: The rights are exact

- **WHEN** the grants script has run
- **THEN** the web app's role may update only these columns: on grants `scopes`, `refresh_allowed`, `authorization_transaction_id`, `updated_at`, `revoked_at` and `client_context_override`; on token families `revoked_at` and `revoked_reason`; on access tokens `revoked_at`; on refresh tokens `consumed_at`
- **AND** it keeps select and insert on those four tables, and delete on token families, access tokens and refresh tokens

#### Scenario: Every column is decided

- **WHEN** a column exists on a grant, token family, access token or refresh token
- **THEN** the web app's role may update it or a guard fixes it, never both and never neither

#### Scenario: Maintenance still prunes

- **WHEN** the scheduled maintenance, as the web app's role, deletes expired access tokens, refresh tokens, token families, codes and transactions
- **THEN** each delete succeeds

#### Scenario: Every flow works as the web app's role

- **WHEN** each flow that writes these tables runs as the web app's role
- **THEN** authorization and consent, code exchange, refresh rotation, every revocation path, the Home sign-in and token mint, client registration and retirement, admission, account deletion and email change complete as before

#### Scenario: A later migration adds a column

- **WHEN** a migration adds a column to a grant, token family, access token or refresh token
- **THEN** the web app's role cannot update that column until the grants script names it

#### Scenario: The grants script runs twice

- **WHEN** the grants script runs a second time
- **THEN** no relation or column right changes for any role

### Requirement: Every issued credential is recorded

The database SHALL write one issuance record for every access token, refresh token, token family, service credential and download ticket row. It SHALL write the record in the transaction that inserts the row. A credential row SHALL NOT be inserted without its record. No role except the schema owner SHALL be able to stop the recording.

#### Scenario: Home mints an access token

- **WHEN** the web app mints a Home access token
- **THEN** one record names the token row, its grant, token family, client, tenant, user and expiry
- **AND** the record's time comes from the database clock

#### Scenario: A client exchanges a code and later rotates its refresh token

- **WHEN** a client exchanges an authorization code
- **THEN** the log gains one record each for the new token family, refresh token and access token
- **AND** a later rotation adds one record each for the new refresh token and the new access token

#### Scenario: A record holds identifiers only

- **WHEN** a record is written
- **THEN** it holds the credential kind, opaque row identifiers, the expiry, the time and the connecting database role
- **AND** it holds no token, digest, secret, file path, address or email

#### Scenario: The web app's role tries to stop the recording

- **WHEN** the web app's role drops or disables a recording trigger, replaces its function, or turns trigger firing off for its session
- **THEN** the database refuses the statement

#### Scenario: A temporary table shadows the log or the grant table

- **WHEN** the web app's role creates temporary tables with the names of the log and the grant table and then inserts a token
- **THEN** the record lands in the real log and names the real grant's tenant

#### Scenario: The record cannot be written

- **WHEN** the database cannot write the issuance record
- **THEN** the credential insert fails and no credential row exists

#### Scenario: A deleted token row is inserted again

- **WHEN** the web app's role deletes a token row and inserts a row with the same identifier
- **THEN** the log holds a second record for that identifier

#### Scenario: The inserting transaction rolls back

- **WHEN** a transaction that inserted a credential row rolls back
- **THEN** neither the row nor its record exists

#### Scenario: Credentials that predate the log

- **WHEN** the migration that creates the log runs
- **THEN** it writes one record for each credential row that already exists, after the recording triggers exist and in the same transaction
- **AND** each of those records is marked as backfilled, carries the migration's time and names the schema owner as its database role

### Requirement: The issuance log accepts writes from the schema owner only

The issuance log SHALL refuse every insert, update, delete and truncate that the schema owner does not run, whatever rights the acting role holds. Only the recording and the prune routine, which the schema owner defines, SHALL write the log. The web app's, the gateway's and the controller's database roles SHALL hold no right on it.

#### Scenario: The web app's role tries to change the log

- **WHEN** the web app's role inserts into, updates, deletes from or truncates the issuance log
- **THEN** the database refuses the statement

#### Scenario: An earlier grants script runs

- **WHEN** an earlier grants script has given the web app's role insert, update and delete on every table, the log included
- **THEN** the database still refuses each of those statements on the log

#### Scenario: The recording still writes

- **WHEN** the web app's role inserts a credential row
- **THEN** the recording writes its record

### Requirement: Issuance records outlive their credentials and stay cheap to write

An issuance record SHALL be kept until at least 90 days after its credential expires, and a record whose credential has no expiry SHALL be kept. Only the prune routine SHALL delete records, in bounded batches from the scheduled maintenance. Recording SHALL add less than one millisecond to the median latency of the Home mint transaction at the 10,000-tenant load target.

#### Scenario: The scheduled maintenance prunes the log

- **WHEN** the reconcile job runs
- **THEN** the prune routine deletes at most 10,000 records whose credential expired more than 90 days ago
- **AND** the job reports how many records it deleted

#### Scenario: The web app's role calls the prune routine early

- **WHEN** the web app's role calls the prune routine any number of times
- **THEN** no record inside its retention is deleted

#### Scenario: A credential without an expiry

- **WHEN** a service credential has no expiry
- **THEN** the prune routine never deletes its record

#### Scenario: The Home mint at the load target

- **WHEN** the same Home mint transaction runs with and without the recording, on the same machine and on data generated for the load target
- **THEN** its median latency rises by less than one millisecond
- **AND** the proof reports the 95th percentile and the write-ahead-log bytes for both

#### Scenario: The prune at the load target

- **WHEN** the log holds generated records at the size of the proof
- **THEN** one prune run reads only the records that it deletes

### Requirement: The issuance log is read in bounded ranges, without the schema-owner credential

A read-only audit role SHALL hold select on the issuance log and on the columns that its checks compare, and no other right. Each documented check SHALL read a bounded range of records. A reader SHALL be able to list one tenant's records a page at a time through an index.

#### Scenario: The audit role reads the log

- **WHEN** the audit role exists and the grants script has run
- **THEN** the audit role can select from the log
- **AND** it can insert, update or delete nothing in the schema

#### Scenario: A check reads a range

- **WHEN** the operator runs a documented check over a range of record identifiers
- **THEN** the check reads that range through the primary key and no other record

#### Scenario: The checks name what they find

- **WHEN** the operator runs the documented checks
- **THEN** they list credential rows that have no record, records whose user is not the tenant's owner, and triggers of the lock or the log that are missing or disabled
- **AND** they list records whose database role is not the web app's role, except backfilled records

#### Scenario: One tenant's records are listed

- **WHEN** a reader lists one tenant's records, newest first
- **THEN** the read uses an index range and returns one bounded page
