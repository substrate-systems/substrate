## ADDED Requirements

### Requirement: OAuth identity fields are unchangeable once written

The database SHALL refuse a change to an identity field of a grant, token family, access token, refresh token or client, a tenant's owner, and a cell's identifier or tenant, and a delete of a grant, client, tenant, user, reviewer credential or cell. A grant, token family, access token or refresh token SHALL change its revocation or consumption time only from empty. Each refusal SHALL bind all roles but the schema owner, whatever rights they hold. Design limits 5, 7 and 12 list exceptions.

#### Scenario: A cell is re-pointed

- **WHEN** the web app's role changes a cell's tenant or identifier, or deletes a cell row
- **THEN** the database refuses the statement and the cell row is unchanged

#### Scenario: A grant is re-pointed

- **WHEN** the web app's role changes a grant's tenant, user, client or resource
- **THEN** the database refuses the statement and the grant is unchanged

#### Scenario: A conflicting insert tries to re-point a grant

- **WHEN** the web app's role inserts a grant that meets an existing live grant, and the conflict action sets an identity field
- **THEN** the database refuses the statement

#### Scenario: A token row is rewritten

- **WHEN** the web app's role changes an access token's digest, grant, token family, client, resource, scopes or expiry
- **THEN** the database refuses the statement
- **AND** the same holds for a refresh token's digest, token family, parent or expiry

#### Scenario: A token family is moved or extended

- **WHEN** the web app's role changes a token family's grant, client or expiry
- **THEN** the database refuses the statement

#### Scenario: A column outside the changeable list is changed

- **WHEN** the web app's role changes any column of a grant, token family, access token or refresh token that no flow changes, such as its reviewer or candidate reference
- **THEN** the database refuses the statement

#### Scenario: A revocation is undone

- **WHEN** the web app's role clears or moves a revocation time that is already set on a grant, token family or access token
- **THEN** the database refuses the statement
- **AND** the same holds for a refresh token's consumption time

#### Scenario: A tenant's owner or a client's identifier is changed

- **WHEN** the web app's role changes a tenant's owner or a client's identifier
- **THEN** the database refuses the statement

#### Scenario: An identity row is deleted

- **WHEN** the web app's role deletes a grant, client, tenant, user or reviewer credential
- **THEN** the database refuses the statement
- **AND** it refuses a truncate of one of those tables, also when the truncate cascades from another table

#### Scenario: The web app's role holds wider rights than the grants script gives

- **WHEN** the web app's role holds select, insert, update, delete and truncate on every table in the schema
- **THEN** the database still refuses each change and each delete above

#### Scenario: A trigger changes an identity field that the statement does not name

- **WHEN** the web app's role runs an update that names no identity field, and a `BEFORE` trigger changes one in the same row
- **THEN** the database refuses the update

#### Scenario: A foreign-key action changes an identity row for the web app's role

- **WHEN** the web app's role deletes a row, and a foreign-key action then changes an identity field or deletes an identity row
- **THEN** the database refuses the statement

#### Scenario: A temporary table shadows a name

- **WHEN** the web app's role creates a temporary table with the name of one of these tables and then tries a change above
- **THEN** the database still refuses the change

#### Scenario: A legitimate flow changes a row

- **WHEN** a flow revokes a live grant, renews a grant's consent, stores an owner's app context, or consumes a refresh token
- **THEN** the statement succeeds

#### Scenario: A foreign-key action changes what a flow may change

- **WHEN** the web app's role deletes an authorization transaction or a token family
- **THEN** the foreign-key action clears the grant's transaction reference, or removes the family's tokens
- **AND** the statement succeeds

#### Scenario: The schema owner changes a row

- **WHEN** the schema owner repairs an identity field, or deletes a user whose grants the cascade removes
- **THEN** the statement succeeds

#### Scenario: The guards that existed before stay

- **WHEN** any role, the schema owner included, changes a candidate row's lineage, a reviewer credential's lineage or a reviewer purpose
- **THEN** the database refuses the statement as it did before

#### Scenario: Nothing turns the refusals off

- **WHEN** the migrations and the grants script have applied
- **THEN** the refusals are in force
- **AND** no setting, job input or stored value turns them off

### Requirement: The web app's database role holds only the OAuth rights its flows need

On the grants, token families, access tokens, refresh tokens and service credentials tables, the web app's database role SHALL hold update rights only on the columns its flows change. It SHALL hold no delete right on grants, clients, tenants, users or reviewer credentials. The grants script SHALL apply these rights on every run, and a second run SHALL change nothing. The gateway's and the controller's rights on these tables SHALL stay as they were.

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
- **AND** so does every reviewer credential flow

#### Scenario: A later migration adds a column

- **WHEN** a migration adds a column to a grant, token family, access token or refresh token
- **THEN** the web app's role cannot update that column until the grants script names it

#### Scenario: The grants script runs twice

- **WHEN** the grants script runs a second time
- **THEN** no relation or column right changes for any role

### Requirement: Only the schema owner can attach a trigger or call the recording routine

The grants script SHALL revoke the trigger right on every table in the schema from every role except the table's owner, on every run. Every non-extension SQL or PL/pgSQL function that runs as the schema owner for another role SHALL pin a search path naming only schemas owned by the schema owner, the bootstrap superuser or the database's owner. `PUBLIC` SHALL not execute the guard, recording or prune routine. Only the web app's role SHALL be granted the prune routine.

#### Scenario: A role was given the trigger right by hand

- **WHEN** a role other than the table's owner holds the trigger right on a table in the schema, and the grants script runs
- **THEN** that role no longer holds the right

#### Scenario: The web app's role creates a trigger

- **WHEN** the web app's role holds select, insert, update, delete and truncate on every table in the schema, and creates a trigger on one of them
- **THEN** the database refuses the statement

#### Scenario: A role attaches the recording routine to its own table

- **WHEN** the web app's, the gateway's, the controller's or the audit role creates a trigger on its own temporary table that runs the recording routine
- **THEN** the database refuses the trigger
- **AND** the log gains no record

#### Scenario: The routines that run as the schema owner are a known set

- **WHEN** a test lists the schema's routines that run with their owner's rights
- **THEN** it finds the health proof, the recording routine and the prune routine, and no other
- **AND** `PUBLIC` holds the execute right on none of them

#### Scenario: Code that runs as the schema owner pins its search path

- **WHEN** a test lists the schema owner's trigger and owner-rights routines in the schema, and each SQL or PL/pgSQL routine outside an extension that a constraint, a column default or an index calls
- **THEN** each one sets a search path that starts with `pg_catalog` and ends with `pg_temp`
- **AND** that path names only schemas owned by the schema owner, the bootstrap superuser or the database's owner

### Requirement: Every issued credential is recorded

The database SHALL write one issuance record for every access token, refresh token, token family, service credential and download ticket row. It SHALL write the record in the transaction that inserts the row. A credential row SHALL NOT be inserted without its record. Whatever select, insert, update, delete and truncate rights a role holds, no role except the schema owner SHALL be able to stop the recording. Design limit 7 lists what else can.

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
- **THEN** it writes one record for each credential row that already exists and whose record the prune routine would keep, after the recording triggers exist and in the same transaction
- **AND** each of those records is marked as backfilled, carries the migration's time and names the schema owner as its database role

#### Scenario: Credentials that ended long before the log

- **WHEN** the migration runs and a token row expired more than 90 days earlier
- **THEN** it writes no record for that row

### Requirement: The issuance log accepts writes from the schema owner only

The issuance log SHALL refuse every insert, update, delete and truncate that the schema owner does not run. That SHALL hold whatever select, insert, update, delete and truncate rights the acting role holds. Apart from the schema owner, only the recording routine and the prune routine SHALL write the log. The web app's, the gateway's and the controller's database roles SHALL hold no right on it.

#### Scenario: The web app's role tries to change the log

- **WHEN** the web app's role inserts into, updates, deletes from or truncates the issuance log
- **THEN** the database refuses the statement

#### Scenario: An earlier grants script runs

- **WHEN** an earlier grants script has given the web app's role insert, update and delete on every table, the log included
- **THEN** the database still refuses each of those statements on the log

#### Scenario: The recording still writes

- **WHEN** the web app's role, which holds no execute right on the recording routine, inserts a credential row
- **THEN** the recording writes its record

### Requirement: Issuance records outlive their credentials and stay cheap to write

An issuance record SHALL be kept until at least 90 days after its credential expires. A token family's record SHALL end when the family is revoked or its row is deleted, if that is earlier. A service credential has no expiry, so its record SHALL end the same way. Only the prune routine SHALL delete records, in bounded batches from the scheduled maintenance. Recording SHALL add less than one millisecond to the median latency of the Home mint transaction at the 10,000-tenant load target.

#### Scenario: The scheduled maintenance prunes the log

- **WHEN** the reconcile job runs
- **THEN** the prune routine deletes at most 10,000 records whose credential expired more than 90 days ago
- **AND** the job reports how many records it deleted

#### Scenario: Another lane of the reconcile job fails

- **WHEN** another lane of the reconcile job fails
- **THEN** the prune routine still runs
- **AND** the job's response reports its counts, or `null` for a part that failed, and a failed part fails the response

#### Scenario: The web app's role calls the prune routine early

- **WHEN** the web app's role calls the prune routine any number of times
- **THEN** no record inside its retention is deleted

#### Scenario: A live service credential

- **WHEN** a service credential is live
- **THEN** the prune routine never deletes its record

#### Scenario: A service credential ends

- **WHEN** the web app's role revokes a service credential, with any revocation time, or the schema owner deletes its row, or a tenant's cell deletion revokes it
- **THEN** the record's end is the database clock's time at that statement
- **AND** the prune routine deletes the record only after 90 days from then

#### Scenario: A token family ends before it expires

- **WHEN** the web app's role revokes a token family, with any revocation time, or deletes its row, or an account's deletion cascades to it
- **THEN** the record's end is the database clock's time at that statement
- **AND** the prune routine deletes the record only after 90 days from then

#### Scenario: A live token family

- **WHEN** a token family is neither revoked nor deleted
- **THEN** its record's end stays the family's expiry

#### Scenario: The Home mint at the load target

- **WHEN** the same Home mint transaction runs with and without the guards and the recording, on the same machine and on data generated for the load target
- **THEN** its median latency rises by less than one millisecond
- **AND** the proof reports the 95th percentile and the write-ahead-log bytes for both

#### Scenario: The prune at the load target

- **WHEN** the log holds generated records at the size of the proof
- **THEN** one prune run reads only the records that it deletes

### Requirement: The issuance log is read in bounded ranges, without the schema-owner credential

A read-only audit role SHALL hold select on the issuance log and on the columns that its checks compare, and no other right. Each documented read of the log SHALL cover a bounded range of records. The check for credential rows without a record SHALL also read the credential tables in full, and the operator SHALL run it on demand. A reader SHALL be able to list one tenant's records a page at a time through an index.

#### Scenario: The audit role reads the log

- **WHEN** the audit role exists and the grants script has run
- **THEN** the audit role can select from the log
- **AND** it can insert, update or delete nothing in the schema, and can call no routine of the log

#### Scenario: A check reads a range

- **WHEN** the operator runs a documented check over a range of record identifiers
- **THEN** the check reads that range of the log through the primary key and no other record of the log
- **AND** the range holds the records of one hour before the previous stop, and at most one page after it: the walk back from the previous stop ends at the nearest record that is an hour older, or at the end of the backfill, and the stop is at most one page past the previous stop
- **AND** the stop of each run is above the previous stop while that stop is below the newest identifier, so the operator reaches the newest identifier by repeating the run from each stop

#### Scenario: The credential check lists only credentials that must have a record

- **WHEN** the operator runs the check for credential rows without a record
- **THEN** it lists only credentials created in the last 90 days and after the second migration was applied
- **AND** a credential older than 90 days is not listed, because the prune may have deleted its record, and that includes a live service credential
- **AND** a credential created at the lower edge of a pass is left to the previous pass, so a token family and its first access token that were created together and sit across a page boundary are not listed
- **AND** every credential without a record is listed in some pass, whatever the number of records in an hour

#### Scenario: A record commits late

- **WHEN** a record commits after a run of the checks has read past its identifier, less than one hour late
- **THEN** the next run reads that record, because each run starts one hour of records before the point where the previous run stopped

#### Scenario: The checks name what they find

- **WHEN** the operator runs the documented checks
- **THEN** they list credential rows that have no record, records whose user is not the tenant's owner, and triggers of the lock or the log that are missing or disabled
- **AND** they list records whose database role is not the web app's role, except backfilled records
- **AND** they list each role other than the owner that holds the trigger right on a table in the schema
- **AND** they list each role that the web app's role is a member of
- **AND** they list each right that the web app's role holds on the log, `schema_releases`, ticket rows and, table-wide, the locked tables beyond what the grants script gives it
- **AND** they list each create right that a role other than a superuser, the schema owner or `pg_database_owner` holds on the database or on a schema outside `pg_catalog` and `information_schema`, and each schema that another role owns

#### Scenario: One tenant's records are listed

- **WHEN** a reader lists one tenant's records, newest first
- **THEN** the read uses an index range and returns one bounded page
