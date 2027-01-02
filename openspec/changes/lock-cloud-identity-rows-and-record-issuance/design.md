## Context

Substrate runs on four database roles. `substrate_owner` owns the schema and runs migrations. `substrate_app` is the web app's role. `exomem_gateway` and `exomem_cellctl` are the gateway's and the controller's roles. This document calls them the schema owner, the web app's role, the gateway's role and the controller's role.

These facts were read from the code at commit `0319e15c`. The facts about functions and recorded issuances were read again at commit `0374b9e9`:

- `scripts/exomem-cloud-grants.sql` gives the web app's role select, insert, update and delete on every table in the schema, on every run. It grants no trigger right. It narrows only the Cloud cell, import, export and image tables. The gateway's role holds column-scoped select on the OAuth tables.
- `scripts/migrate.ts` applies a second file afterwards, `scripts/exomem-cloud-access-grants.sql`. That file sets rights on the access tables only.
- The gateway resolves a bearer in one statement (`findCloudOAuthAuthority`). It finds the token row by a plain SHA-256 digest of the secret. It takes the tenant and the user from the grant row, not from the token row.
- No row is written when a credential that the gateway admits is issued, apart from the credential row itself. No trigger fires on a token insert. Migration 0120 records each owner export, import operation grant and cell deletion that the control plane issues for a cell. Its `SECURITY DEFINER` trigger function `exomem_cloud_record_issuance` writes one row for each in `exomem_cloud_issued_entries`.
- Three guards already fix columns on the tables of this change, for every role, the schema owner included. Each is a `BEFORE UPDATE` row trigger that runs on every update of its table. The candidate-lineage guard covers grants, codes, token families, access tokens and refresh tokens. The reviewer-purpose guard covers tenants and invites. The reviewer-credential lineage guard covers reviewer credentials.
- The schema has eight `SECURITY DEFINER` functions. One is the health proof of migration 0070. The others come from migrations 0103, 0104, 0105, 0115 and 0120: they clear retired import recipients, read and prune restore requests, guard manual writer authority and export attempts, and record control-plane issuances. Each migration revokes their execute right from `PUBLIC`. None of them writes a table of this change.
- Each of those eight functions pins `search_path` to `pg_catalog` alone and qualifies every name with its schema. Migrations 0103 and 0122 pin three trigger functions to `pg_catalog`, their schema and `pg_temp`. Every other trigger function runs with the path of the session that fired it. Several name tables and functions without a schema. The function behind one column default calls a `pgcrypto` function, which lives in `public`.
- `vercel-build` runs `scripts/vercel-maybe-migrate.ts`, which applies migrations with the schema-owner credential and then the grants script. The release that is already serving meets the new schema while the build runs.
- `scripts/migrate.ts` connects with `DATABASE_MIGRATION_URL`: the connection pooler's session-mode entry, with the schema owner's credential. This document calls that address the migration address.
- No statement in `src` deletes a grant, client, tenant, user, service credential or reviewer credential. Every revocation statement keeps a time that is already set.
- `ops/exomem-hosted-schedules.json` runs the reconcile job (`exomem-reconcile`) every minute. Its OAuth maintenance deletes at most 500 rows of each kind for each run.

Load target: `openspec/project.md` records 10,000 tenants. Neither `docs/runbooks/exomem-cloud-operations.md` nor the `exomem-hosted-mcp-oauth` spec records a latency budget for the Home token mint or the token endpoint. The only database-time figure they record is the client partition check, under one millisecond. D7 sets the same bound for the work that this change adds.

## Goals / Non-Goals

**Goals**

- The database records every credential that the gateway admits from the web app, and every browser session (the six kinds in D1). The web app's role cannot alter the record.
- On the column-locked tables, the web app's role cannot change an existing credential row's identity or revive a revoked credential. It cannot delete an identity row.
- These controls hold whatever select, insert, update, delete and truncate rights a grants script gives the web app's role.
- No web deployment environment holds a credential that can remove those controls.
- Every flow that exists today keeps working, on the release that serves during a deploy too.

**Non-Goals**

- Preventing issuance. The web app signs users in, so it can issue a credential for any account. The log records that it did.
- Holding against a role that holds the trigger right on a table. D2 says why, and what keeps that right away.
- Covering what the web app does with keys it holds for other purposes. The section "What the claim does not cover" lists each case.
- Reducing how many tokens Home mints. Home mints one token for each tool call. That is the log's largest source, and it stays.

## Decisions

### D1. The lock and the log cover every login that the account service issues

The stated problem was OAuth tokens. The account service issues five kinds of credential that the gateway admits, and each one reaches a tenant through rows that the web app's role can write today:

| Credential | What the gateway reads | How it reaches the tenant |
|---|---|---|
| Access token | the access token row by digest | token family, then grant |
| Refresh token | nothing; the token endpoint reads it | token family, then grant |
| Token family (login) | the family row by identifier | grant |
| Service credential | the service credential row by digest | the row's own tenant |
| Download ticket | a signed ticket that names a token family and a grant | grant |

The sixth kind is the browser session, a row of `exomem_sessions`. The gateway does not read it. The web app admits it, and then mints Home's tokens or connects an app in its name. A session is a login for a person, so a session made for another person must leave a line too. Without that line, someone with the web app's role could sign in as a person, read what Home shows through the web app, and leave only the token records that the person's own visit leaves. Every way to sign in ends in one insert into this table: an emailed link or code, a passkey, an invitation, a reviewer's sign-in, a completed recovery and a reset. The six share one trigger for that reason, and no flow's SQL changes. The pending records that come before a session, such as a sent link or a recovery session, are not logins and stay outside.

A lock on access tokens alone would leave three silent paths. The web app's role could insert a service credential for any tenant. It could rewrite a service credential's digest or tenant. It could sign a download ticket against any live Home token family, with no insert at all. The lock and the log therefore cover these five kinds and the session, and D8 gives the download ticket a row.

A refresh token never reaches the gateway, but the web app exchanges it for an access token that the gateway admits. The claim lists it, and the cost is one record for each rotation.

### D2. Column rights deny the web app's role; guards hold when the rights fail

The grants script gives the web app's role these rights on every run:

| Table | Changeable columns | One-way columns | Delete |
|---|---|---|---|
| `exomem_oauth_grants` | `scopes`, `refresh_allowed`, `authorization_transaction_id`, `updated_at`, `revoked_at`, `client_context_override` | `revoked_at` | removed |
| `exomem_oauth_token_families` | `revoked_at`, `revoked_reason` | `revoked_at` | kept |
| `exomem_oauth_access_tokens` | `revoked_at` | `revoked_at` | kept |
| `exomem_oauth_refresh_tokens` | `consumed_at` | `consumed_at` | kept |
| `exomem_cloud_service_credentials` | `revoked_at`, `revoked_by_principal_digest` | both | removed |
| `exomem_sessions` | `last_seen_at`, `revoked_at`, `auth_methods`, `factor_checked_at`, `factor_check_misses`, `sign_in_check_used_at`; the guard also lets a delete of the older session clear `rotated_from_session_id` | `revoked_at` | kept |
| `exomem_oauth_clients` | every column except `id` and `client_id` | none | removed |
| `exomem_tenants` | every column except `owner_user_id` | none | removed |
| `exomem_cloud_cells` | `desired_state`, `desired_image`, `storage_gib`, `cancellation_notice_sent_at`, `deletion_grant`; the grants script already gives exactly these | none | never held |
| `exomem_users` | every column | none | removed |
| `exomem_marketplace_reviewer_credentials` | every column | none | removed |

The first six tables are column-locked: every column outside the changeable list is a fixed column. That includes the reviewer and candidate columns, which the gateway's lookup also reads.

The changeable lists come from an inventory of every statement in `src` that writes these tables. No flow needs a column outside its list.

Column rights are the first control, because the database enforces them before any code runs. They are not enough alone. The grants script of an earlier release gives the web app's role update and delete on every table. A revert applies that script. So does a rebuild of an earlier commit while the web deployment still holds the schema-owner credential.

**Guards.** A guard is a trigger that refuses a statement unless the schema owner runs it. Guards do not depend on the grants script. They do three jobs:

- **Fixed columns.** On a column-locked table, a guard refuses a change to any fixed column. On clients and tenants, it refuses a change to the columns that the table above excepts. On cells, it refuses a change to `cell_id` or `tenant_id`, because the gateway reaches a cell through its tenant.
- **One-way columns.** A guard refuses a change to a revocation or consumption value that is already set. Every revocation statement today either keeps the old value or filters on an empty one.
- **Deletes.** On every table whose delete the table above removes or never held, a guard refuses a delete and a truncate. No flow deletes a cell row: a cell ends as `desired_state = 'deleted'`, and no role holds delete on cells. A truncate that cascades from another table meets the same guard.

Every guard calls one function, built this way:

- The schema owner owns it. It runs with the caller's rights, because it must see who the caller is.
- It sets `search_path = pg_catalog, pg_temp`. PostgreSQL otherwise searches temporary tables before every schema, and any role can create a temporary table.
- It reads the table's owner in `pg_catalog` and nothing else. It reads no table that a role could shadow, and none that the caller could lack rights on.
- It refuses when `current_user` is not the table's owner.
- `PUBLIC` holds no execute right on it. D5 gives that rule for every function of this change.

**A guard checks the stored row.** Each guard on an update is an `AFTER UPDATE` row trigger. Its `WHEN` clause compares the old and the new value of each fixed column, and of each one-way column that was already set. PostgreSQL evaluates that clause after it has stored the row, so the clause sees what every `BEFORE` trigger left. When no listed value differs, no function runs. An ordinary Home mint therefore runs no guard function: its retirement statement matches no row, and its upsert changes only `updated_at`.

A `BEFORE UPDATE OF` trigger would not do. PostgreSQL fires one only when the statement's `SET` list names a listed column. A `BEFORE` trigger that changed a fixed column afterwards would pass unseen.

**A guard judges the role that ran the statement.** Every guard on a row is an `AFTER` trigger, on a delete as on an update. PostgreSQL runs a foreign-key action as the table's owner. It fires the `AFTER` row triggers that the action queued later, at the end of the outer statement, as the role that ran that statement. A guard therefore refuses a foreign-key action that the web app's role started, when the action changes a fixed column or deletes an identity row. A test pins this behaviour on the server version that CI runs, and the rollout reads that production runs the same major version.

One action of that kind exists: deleting a reviewer credential clears a grant's reviewer reference. No code deletes a reviewer credential, so the web app's role also loses that delete, and a guard refuses it.

**The existing guards stay.** The candidate-lineage guard, the reviewer-purpose guard and the reviewer-credential lineage guard (Context) keep their rules. The first migration only pins their `search_path` ("The create right", below). They own their rules: they bind every role, the schema owner included, and the candidate-lineage guard binds only a row that belongs to a candidate. The new guards bind every role except the schema owner, on every row. Both kinds refuse a change to a lineage column by the web app's role, and neither replaces the other. A lineage column sits in a new guard's list only because it is outside the changeable list.

**Two lists.** A column-locked table has two lists: the changeable columns in the grants script, and the fixed columns in its guard's `WHEN` clause. Each is the other's complement. The guard keeps its own list on purpose, because it must hold when the grants script is wrong. A test asserts that every column of a column-locked table is in exactly one of them, so a new column forces a decision.

One generic guard that compares every column outside an allow-list was weighed. It would fix a new column by default. It would also add one function call to every update, beside the candidate-lineage guard that already runs there. That cost is small. The `WHEN` form was chosen because it costs no call and serves every guard with one function.

**The schema owner is exempt** for two reasons. Its repairs, its test fixtures and its cascades must work: deleting a user removes that user's grants. It can also drop any trigger, so a guard against it would prevent nothing.

The body of a `SECURITY DEFINER` function that the schema owner owns runs as the schema owner, so its statements pass every guard. Each such function is part of the lock. The schema has eight today (Context), and none of them writes a table of this change. This change adds two, in D5 and D6. A test pins the full set. When the test fires wrongly, a migration that adds a legitimate definer function fails CI until its author adds the function to the set. The author pays one line, in review, and nothing reaches production.

**The trigger right.** A trigger that a role attaches to a table runs inside every statement that touches the table. When that statement is a foreign-key action, or belongs to a definer function, a `BEFORE` trigger's code runs as the schema owner. So does every statement that the code runs. The trigger's function can live in the role's temporary schema. So a role that holds the trigger right on one table of the schema can run its own code as the schema owner. No guard holds against that.

The lock is therefore stated against the rights that a grants script gives: select, insert, update, delete and truncate. Three things keep the trigger right away:

- The grants script revokes it on every table in the schema, from `PUBLIC` and from every role that is not the table's owner, on every run. The earlier grants script does not grant it, so a revert does not bring it back. No flow creates a trigger. When the revoke fires wrongly, a new tool that needs the right fails until a grants change names it. The operator pays that one reviewed commit.
- A test and the runbook's checks read the catalog: no role but the owner holds the trigger right on any table in the schema.
- The rollout and the runbook's checks read that the web app's role is a member of no role. A membership could carry any right.

An event trigger that refuses `CREATE TRIGGER` to other roles would hold without the grants script. It needs a superuser to install, and migrations run as the schema owner. It was not adopted.

**The create right.** A role that can create a schema can also run its code as the schema owner, with no trigger right. It defines an operator in its own schema and puts that schema first on its path. It then deletes a row whose foreign-key action updates a table with an owner-owned `BEFORE` trigger. The trigger's function runs as the schema owner, and an unqualified operator in it resolves to the role's own. PostgreSQL never searches a temporary schema for operators or functions, so the route needs a real schema. The create right on the database gives one. Two things close it:

- The first migration pins `search_path` on every function that the database can run as the schema owner for another role. These are the schema owner's trigger functions and `SECURITY DEFINER` functions in the schema, and each SQL or PL/pgSQL function in the schema that a constraint, a column default or an index calls. The set holds only functions that the schema owner owns and that belong to no extension: a C or internal function looks up no names, and the schema owner cannot alter an extension's functions. A function that one of them calls runs under its caller's path.
  - A function that already sets `search_path` keeps its schemas, in their order. The migration appends `pg_temp` only when `pg_temp` is not already last. The function's own migration chose those schemas, and widening them would add a schema that the function never needed. The eight functions pinned to `pg_catalog` alone therefore get `pg_catalog, pg_temp`. The three trigger functions pinned to `pg_catalog`, their schema and `pg_temp` keep that pin. Every function of this change sets `pg_catalog, pg_temp` itself.
  - A function with no `search_path` setting gets the general pin: `pg_catalog`, then every schema of the migration's own path, then `pg_temp`. Each of these bodies names schema objects without a schema, and one calls `pgcrypto` in `public`. Production's path is `public`; a test's is its own schema, then `public`. Each body therefore resolves as it does today, except that a temporary table can no longer shadow a table. A schema that another role owns would put that role's operators into a pin. The migration therefore checks each schema of its path first. The schema owner, the bootstrap superuser or `pg_database_owner` must own it. On PostgreSQL 15 and later `public` belongs to `pg_database_owner`, which stands for the database's owner. When the check fires wrongly, because the owner of a schema on the path is harmless, the migration raises an error that names each such schema and its owner, and it rolls back. The old schema keeps serving. The operator pays one failed migration job, until the schema's owner is changed or the schema leaves the migration role's path.
  - A test reads the catalog: each of those functions pins a path that starts with `pg_catalog` and ends with `pg_temp`. When the test fires wrongly, a migration that adds such a function fails CI until its author adds one `SET` clause. The author pays, and nothing reaches production.
- The pinned path never names a schema that the role created, so the pin alone closes that route. It cannot close the route through a schema that the path names. The create right on the database also lets a role create a schema named after the schema owner, which the default path `"$user", public` searches first in the owner's own sessions. The rollout and the runbook's checks therefore read that no role other than a superuser, the schema owner or `pg_database_owner` holds a create right on the database or on a schema outside `pg_catalog` and `information_schema`, directly or through a membership, and list each schema that another role owns. Superusers hold every right, and each schema's owner holds the create right on it, so the read leaves those out.

The SQL functions that the web app's queries call stay unpinned. They run with their caller's rights, and the planner does not inline a SQL function that pins its path. Three SQL functions in the set lose inlining once pinned. Check constraints call `exomem_auth_methods_known` and `exomem_mcp_protocol_versions_are_valid` once per written row, so their cost is negligible. A partial index on clients calls `exomem_oauth_client_partition_of`, and the client admission queries call it too. It keeps its pin, because the index runs it for every role that writes a client row. Those queries now call it once for each row that they read, instead of inlining it.

Insert rights stay whole-table. An insert is the recorded operation, so a narrower insert list would close nothing.

Users and tenants lose delete because a grant's foreign keys cascade from both. The grant's guard would refuse that cascade. The missing right refuses it first, with a plain error.

### D3. Token rows stay deletable, so a delete and an insert can replace one

The web app's role keeps delete on token families, access tokens, refresh tokens, codes and transactions. The scheduled maintenance deletes expired rows and rows revoked more than a day ago. The Home mint deletes its grant's expired tokens.

A delete followed by an insert can therefore replace a token row. The web app's role could delete a connected app's access-token row and insert a row with the same digest under another tenant's grant. The app's existing secret would then reach the other tenant's cell. The insert writes a record that names the other tenant. Nothing in that record names the app's owner.

Two ways to close this were weighed and rejected:

- **Refuse a digest that the log has already recorded.** The log would then hold digests. It would also need a unique index over the whole retention. A digest lands at a random place in that index, so each token insert at the load target would read a page that is not in memory.
- **Refuse a delete of a row that is still live.** A revoked row must stay deletable, and the web app's role may revoke. Revoke, delete and insert would still work.

Neither removes the outcome. The account service answers each app's refresh request, at most 60 minutes later. It can hand the app a token for another tenant there, through an ordinary recorded insert. Limit 1 states this.

### D4. The lock has no switch

The lock and the log are in force from the moment the migrations and the grants script apply. Nothing arms or disarms them. Relaxing either one takes a migration or a grants change, which is a reviewed commit on `main` like any other.

An earlier draft kept an owner-only state row that the operator could flip from the migration job. The lock could then lift with no commit and no record. While it was lifted, the web app's role could have falsified records after the fact. The state row is gone.

Three things follow:

- The merge is the step that applies the lock to production. The operator approves it as that.
- The proof before the merge carries the weight. It runs every flow as the web app's role, on the real rights and guards.
- The schema owner keeps an emergency path: one statement that grants a column or disables a trigger. The runbook names each statement and what it suspends. A hand-typed grant lasts until the next run of the grants script. A disabled trigger stays disabled, so the runbook's checks list every trigger of this change that is missing or disabled.

The existing test suites set up fixtures as the role that owns the schema, so the guards do not change them. A suite that changes a fixed column or deletes an identity row through the web app's role moves that step to the schema owner.

### D5. The issuance log

Two existing options were checked first. `exomem_audit_events` exists and has no writer. It describes operations, with an outcome and size buckets, and has no column for a credential, grant, token family or user. Its two indexes would also add work to every token insert. The `pgaudit` extension writes statements to the server's log file. That needs server-level installation, and a reader cannot query the file beside the rows it describes. A table with a trigger is the smaller mechanism.

A third option was weighed and rejected for this change: recording at the gateway on each admission, a use log. It puts a write and a de-duplication on the gateway's hot path for every request. The issuance log and the ticket-row requirement already close the paths that this change targets. A use log is a later step for limit 9, which says that the log does not record use.

One table, `exomem_cloud_issuance_log`, holds one record for each credential insert:

| Column | Meaning |
|---|---|
| `id` | identity column, in insert order |
| `recorded_at` | the time the transaction started |
| `credential_kind` | `access_token`, `refresh_token`, `token_family`, `service_credential`, `download_ticket` or `browser_session` |
| `credential_id` | the credential row's identifier |
| `grant_id`, `family_id`, `client_id` | as the credential row names them, or read through its token family |
| `tenant_id`, `user_id` | read from the grant, from the service credential's own tenant, or from the browser session's own row |
| `expires_at` | the credential's expiry. A service credential has none: its record stays empty while the credential is live, and takes the database clock's time when the credential ends (D6) |
| `database_role` | the role that connected (`session_user`) |
| `backfilled` | true only for a record that the migration wrote for an older row |

The six kinds are a closed set that this schema fixes: one for each table that has a recording trigger. A check constraint holds them.

The six credential tables hold token families, access tokens, refresh tokens, service credentials, download tickets and browser sessions. An `AFTER INSERT` row trigger on each one calls one recording function. The schema owner owns it. It is `SECURITY DEFINER`, because it writes a table on which its caller holds nothing. It sets `search_path = pg_catalog, pg_temp`, qualifies every name with the schema, and is created through `current_schema()`. A temporary table cannot redirect its read of the grant or its write to the log.

**The log refuses every other writer.** A guard on the log refuses an insert, update, delete and truncate unless the schema owner runs it. The guard reads only the role, so it runs once for each statement, and a prune calls it once. The recording function and the prune function run as the schema owner, so their writes pass. The web app's, the gateway's and the controller's roles also hold no right on the log. The migration revokes those rights in the transaction that creates the table, because default privileges would grant them. The grants script repeats the revoke on every run. The guard is what holds when an earlier grants script runs.

**Who may call the functions.** PostgreSQL gives `PUBLIC` the execute right on every new function. With it, any role could attach the recording function to a trigger on its own temporary table, and append records for rows that never existed. The migration therefore revokes execute from `PUBLIC` on every function that this change adds. The grants script repeats that on every run. Only the prune function is granted again, to the web app's role (D6). No role needs a grant on the recording function or on the guard function. PostgreSQL checks the execute right when a trigger is created, not when it fires.

Other points:

- **No foreign keys.** A record outlives its credential row, and the insert stays cheap.
- **Identifiers only.** The log holds no token, digest, secret, principal, path or address. It fits the content-free telemetry requirement of the OAuth spec.
- **Tenant and user are copied.** The copy costs one primary-key read of a row that the same transaction has just touched. D12 uses it to read one tenant's records.
- **Existing rows.** The migration writes a record for each credential row whose record the prune would keep: the end that the recording function would write is empty, or is at most 90 days before the migration. A token that expired longer ago gets no record, because the prune would delete it at once, and a large old table would only lengthen the lock. Those records are marked `backfilled`. Their `recorded_at` is the migration's time, not the issuance time, and their database role is the schema owner.
- **Order inside the migration.** The migration creates each recording trigger first and writes the older rows' records afterwards, in the same transaction. Creating the trigger locks the table against writes until the commit. No row can then land between the two steps without a record.

**What the migrations lock.** Creating a trigger locks its table against inserts, updates and deletes until the commit. Reads continue, the gateway's lookups included. The change splits the work, so that the longer migration locks fewer tables. The third migration (D13) locks the rollout, settings and cell tables, for a catalog change only. The first two:

- The first adds `schema_releases` and the guards, and pins the functions' paths. It locks users, tenants, cells, reviewer credentials, sessions, clients, grants, token families, refresh tokens, access tokens and service credentials. It changes only the catalog, so it commits soon after it holds the last lock.
- The second adds the log, the ticket table, the recording triggers, the cell trigger of D6 and the records for existing rows. It locks cells, sessions, token families, refresh tokens, access tokens and service credentials until it has written those records. Sign-in, code exchange, refresh, the Home mint, token revocation, service credential requests, cell changes and the maintenance wait for it. Its length grows with the rows that its backfill reads, which are the full session, token family, access token, refresh token and service credential tables, because no expiry index covers every retained row: the refresh token index covers only unconsumed rows. The rows that it writes add to that. The migration runs once, against today's data, so task 7.4's query counts the rows that each read scans, and the window and the go/no-go use that count.
- Each migration takes all its locks first, with one `LOCK TABLE` statement in the mode that creating a trigger takes. PostgreSQL takes them one at a time, in the order listed above, and the second migration takes cells first: a cell's change writes the service credentials after it, through the trigger of D6. Admission writes users before tenants, and every revocation and issuance writes grants, then token families, then tokens, in that order. Three flows write in another order: cell deletion writes the OAuth tables, then tenants, then users, deletion finish writes tenants before users, and the lifecycle sweep writes a cell before its tenant. Any of them can deadlock with the first migration, and PostgreSQL then fails one of the two transactions. The reconcile job runs both flows every minute (`ops/exomem-hosted-schedules.json`), so a failed deletion step runs again a minute later. A deadlock fails the migration's job like a lock timeout does, and the operator starts the job again. A service credential request locks the tenant, then the cell through D6's trigger. That is the order of deletion finish, which waits for the request on the tenant, and the reverse of the lifecycle sweep. If the sweep and a request for the same tenant overlap, they can deadlock, and PostgreSQL fails one of them. The sweep runs again a minute later. A request that PostgreSQL fails answers 503 `SERVICE_CREDENTIAL_RETRY` with `Retry-After: 3`, and the operator sends it again.
- Each migration sets a lock timeout of five seconds. Without one, its lock request would wait behind any long transaction, and every later write would wait behind the request. The timeout bounds each wait, not the migration. While the migration waits for one lock, it holds every lock that it took before, and new writes to the table it waits for queue behind its request. In the worst case, a write to users waits through all ten waits of the first migration, about 50 seconds, before that migration commits or fails. When a wait times out, the migration fails, the job fails, and a later run tries again.
- If the second migration fails, the guards are in force without the log. No flow depends on the log, and a later run adds it.

The recording fails closed: when the record cannot be written, the credential insert fails. This prevents a credential that exists with no record, which is the claim itself. When it fires wrongly, sign-in and Home fail for every user until the schema owner disables the trigger with one statement. The proof in `tasks.md` runs every flow through the trigger before release, and the runbook names that statement.

### D6. Records are kept until 90 days after the credential expires or ends

The cutoff uses 90 elapsed days. A session's time zone does not change it.

A record is deleted once its credential expired, or ended, more than 90 days ago. A token family and a service credential end when they are revoked or their row is deleted. The session policy sets the expiry: a token family lasts `EXOMEM_OAUTH_SESSION_MAX_DAYS` from sign-in, 365 days by default and at most 730 (`src/lib/exomem-hosted/oauth-session-policy.ts`). A refresh token lasts `EXOMEM_OAUTH_REFRESH_IDLE_DAYS`, 30 days by default and at most 90, and never past its family's expiry. An access token lasts one hour, also never past its family's expiry. The database bounds no expiry, so a role that writes a far expiry only lengthens retention.

A service credential has no expiry. Its record has no end while the credential is live, and the prune never deletes it. When the credential is revoked, or its row is deleted, the recording function sets the record's end to the database clock's time. It runs from an update trigger on the revocation time and a delete trigger, and it sets a record's end once. The prune then deletes the record 90 days later. The function reads the clock, not the row's `revoked_at`. The web app's role writes that column, and a past time would bring the prune forward and erase the record of a credential that the role issued. The audit's credential index finds the record by kind and identifier. For a revoked credential that exists when the migration runs, the record's end is the migration's time.

A token family's record holds the family's expiry from the insert. The same recording function moves it to the database clock's time when the family is revoked or its row is deleted, if that is earlier. An update trigger on the revocation time and a delete trigger run it, and a delete that an account's deletion cascades to runs it too. The function reads the clock, not the row's `revoked_at`, for the same reason as above. A revocation is one-way, and a revoked family cannot be used, so the web app's role cannot end a live family's record early. The same credential index finds the family's record. For a family that is revoked when the migration runs, the record's end is the migration's time, unless the family expired earlier. An access token's and a refresh token's record do not end early. Each keeps its own expiry.

The end of a tenant's last cell that is not deleted revokes its service credentials, in the database. An `AFTER UPDATE` row trigger on the cells table fires when a cell's desired state becomes `deleted`, and an `AFTER DELETE` trigger fires when a row that is not yet deleted goes. Each first reads the tenant's cells that are not deleted. When one remains, it revokes nothing. Otherwise it sets `revoked_at` to the database clock on the tenant's unrevoked service credentials and leaves the revoking principal empty, because no operator revoked them. The recording function's trigger then ends each record. The database does this, not the web app's code, so the release that serves during a build, and an instant rollback to the release before this one, still end the credentials: no flow's SQL changes. A credential belongs to the tenant, so a live one would otherwise serve the tenant's next cell after re-admission, and its record would stay open and never be pruned. The trigger function runs with its caller's rights, not the schema owner's. Only the web app's role sets a cell's desired state, and it already holds update on the revocation column, so no grant changes. The gateway's role reads cells only, and the controller's role writes observed columns only, so neither fires it. The schema owner is the only role that can delete a cell row, so the delete trigger covers it. Since migration 0117, a re-key holds two cells that are not deleted for one tenant: the old cell, read-only and marked with the new cell's identifier, and the new cell. The cutover sets the old cell to deleted while the new one serves, and the credentials must keep serving the new cell. The trigger therefore uses the condition of the migration's one-time revoke below: the tenant has no cell other than deleted ones once the statement's change is in place. It reads the remaining cells with `FOR SHARE`. When two transactions delete a tenant's two cells at once, each waits for the other's row lock. PostgreSQL then fails one of them with a deadlock, and the other sees the committed state, so no credential stays live without a cell. The web app's role already holds update on the columns that the share lock needs. A second update, or a delete of a row that is already deleted, changes nothing. A `BEFORE INSERT` row trigger on the service credentials table closes the opposite order. Without it, a credential that commits just after the deletion's trigger ran would stay live and serve the tenant's next cell. The trigger reads the tenant's cell that is not deleted with `FOR SHARE`, and refuses the insert when none exists, with SQLSTATE `23503` and the constraint name `exomem_cloud_service_credentials_live_cell`. A deletion that starts after the insert waits for the inserting transaction to commit, and the deletion's own trigger then revokes the new credential. An insert that waits for a deletion finds the updated row, finds no live cell when the deletion commits, and is refused. The service credential request answers that refusal as `SERVICE_CREDENTIAL_TENANT_INELIGIBLE` (409), the answer for any tenant without a live cell. This trigger function also runs with its caller's rights. The web app's role is the only role that inserts credentials. It holds select on the cell and update on the columns that the share lock needs, so no grant changes. Both triggers take the cell's lock before the credential: the insert locks the cell's row before its own row exists, and the cell trigger writes the credentials after the cell row, as D5's order requires. Afterwards, a token family's record and a service credential's record last 90 days. The migration also revokes once, at its own time, every unrevoked service credential of a tenant that has no cell other than deleted ones, so the credentials of accounts that a release before this one deleted end too. No record stays open after that. An access token's record lasts until 90 days after its own expiry, which is an hour at most from its issue. A refresh token's record lasts until 90 days after its own expiry, which is the idle window at most from its issue: 30 days by default, at most 90. The longest window after deletion is therefore the refresh token's idle bound plus 90 days, which is 120 days by default and 180 at most. A download ticket's record lasts a day plus 90 days at most. A browser session's record lasts until 90 days after the session's own expiry, which is seven days from sign-in, whether or not the session is revoked before.

The expiry is safe to key on. It is set at insert and is a fixed column afterwards. A credential cannot be used after its expiry, so no usable credential loses its record early.

A prune function deletes the records. The schema owner owns it, and it is `SECURITY DEFINER` with the same `search_path` rule as the recording function. Of the roles granted the right to execute it, only the web app's role is one. Each call deletes at most 10,000 records. The reconcile job calls it once a run as a lane of its own, beside the OAuth maintenance. Another lane's failure does not stop it. A part of it that fails is reported as `null` and fails the job's response with `503`, which carries the counts. At one run a minute it can delete 14.4 million records a day. D7 estimates 1.5 million new records a day at the load target. A backlog from a week without the job clears in about a day.

The web app's role may call the function at any time, and it still deletes only records past their retention. The 90 days is a constant inside the function, not a setting: changing it needs a migration, which is a public commit.

A btree index on `expires_at` serves the prune. The alternatives were worse. A partitioned log would make every token insert depend on partition upkeep. A block-range index would go stale as long-lived token family records pin old ranges.

The companion re-key plan must end a failed import's reserved cell by setting its desired state to `deleted`, not by deleting its row. The cells delete lock refuses a delete by every role except the schema owner, so a delete by the web app's role fails.

Only a read-committed transaction may delete a live cell or set it to deleted. After waiting for issuance's cell lock, the revocation must see the newly committed credential. The web transaction already uses read committed. The database refuses a fixed-snapshot deletion rather than leave a credential live.

### D7. Cost on the hot path, at the load target

A Home tool call runs about seven statements today. One checks the cell before the transaction. Inside it come the client lookup, the retirement of a stale grant, the grant upsert, the token family lookup, the delete of expired tokens and the token insert. A new token family adds one insert.

This change adds work in two places. The token insert gains:

- one read of the grant by primary key;
- one log insert with five index entries. The identity lookup and late-commit replay share the live insert;
- one call of the log's guard.

Each update of a column-locked table gains the evaluation of its guard's `WHEN` clause, which calls no function.

Budget: this work adds less than one millisecond to the Home mint transaction. No budget is recorded for this path today (see Context), so this change sets one for its own work.

Volume, from constants in the code and one assumption:

- Home refreshes every 30 seconds for each visible tab, and each refresh mints one token.
- An interactive access token lives 60 minutes, so a connected app adds at most two records an hour: one access token and one refresh token.
- A refresh token expires after its idle window, 30 days by default, so its record lives up to 120 days.
- Assumption, not a recorded figure: each of 10,000 tenants keeps Home visible for one hour a day and runs two apps for eight hours.

Use that traffic mix and the retention periods to size the representative
dataset. Measure storage with the audit indexes before rollout.

The log also costs outside the request:

- Each record is written once and deleted once. Both writes contribute to the write-ahead log.
- Each base backup grows by the log's size, and a restore takes longer in proportion.

Proof, on a disposable PostgreSQL:

- **Instrument.** `pgbench` runs the Home mint transaction's statements as a custom script, over generated data for 10,000 tenants. The same script runs with and without this change's triggers, five runs each, on the same machine and data. The script and the generator are not in this repository. They are kept with the private record of the run, together with its outputs, so a later change to the triggers or the guards reruns the proof with the same instrument.
- **Size.** The instrument holds 10 million generated records. Its results describe that sample and the tested client count. Latency at the projected log size and concurrency remains unverified. The expiry index also holds credentials with different lifetimes and records whose expiry can change.
- **Result.** The run's outputs are kept as a private record outside this repository, and task 5.8 states the outcome and the commit that the run measured. The median must rise by less than one millisecond.
- **Plans.** Run `EXPLAIN (ANALYZE, BUFFERS)` on one prune and on each current D12 query. The prune should read only the records it deletes. Each D12 read must use a bounded range or lookup on the log. The credential check pages through the source tables by primary key, then probes the log's credential index for eligible rows.

### D8. A browser's download ticket gets a stored row

In this change, a download ticket is the browser's ticket, which the web app signs. An agent's download ticket (`fetch-cloud-originals-with-a-ticket`) needs no row, so the check must not refuse it where the two share code.

A download ticket is a signed message that names a token family, a grant and a path digest. The web app signs it with a key that the gateway shares.

The web app now stores one row for each ticket in `exomem_cloud_download_tickets`: an identifier, the token family, the path digest and the expiry. A recording trigger writes the issuance record.

- **Key.** A unique key covers the token family, the path digest and the expiry. The web app inserts with `ON CONFLICT DO NOTHING`. Two tickets with the same three values carry the same authority and share one row and one record.
- **Rights.** The web app's role holds select, insert and delete. The gateway's role holds select. A guard refuses every update unless the schema owner runs it.
- **No foreign key, and no grant column.** A signed ticket can authorize a download for at most one day, and the gateway joins the token family when the ticket is used. The row names no grant, because nothing reads one: the gateway's lookup requires the ticket's token family to carry the grant that the signed ticket names. The recording function reads the grant, the tenant and the user through the family. An insert for a family that does not exist fails, because the recording fails closed. A role that can insert can name another tenant's family with that family's real grant, and the gateway then admits the ticket. That is issuance, which the log records and this change does not prevent (limit 1).
- **Prune.** A new ticket looks up a bounded set of expired rows through the expiry index before trying any locks. It retires one available row and skips the cleanup if every candidate is locked. The scheduled job drains idle backlog and rows skipped during contention. If the recorder is disabled for emergency repairs, only the scheduled cleanup runs. An expired ticket cannot authorize a download while its row awaits deletion.

The gateway checks the signature as today and then requires the matching unexpired row. The check is one more condition in the statement that already resolves the ticket's login. A media request therefore makes no extra round trip, and each byte-range request costs one more index probe. A test counts the statements of a download request before and after.

The ticket format does not change. The row is found by the fields that the ticket already carries, so the gateway needs no new ticket version and the two releases need no flag:

1. The web release stores rows. The gateway in service ignores them.
2. The gateway release requires rows. It rolls at least one maximum ticket lifetime after the web release, which is one day. Every gateway image built from `main` after the merge requires rows, so the hold covers every gateway roll in that day, not only the planned one.

A rollback runs the other way. Once the gateway requires rows, the gateway rolls back before the web app does. A web release from before this change stores no row, and the newer gateway would refuse every download.

The path digest stays in the ticket row, which the maintenance deletes after the ticket expires. It is not copied into the issuance log.

The gateway's upload capsule needs no row. The gateway signs it with its own key after it has authenticated a bearer.

The download ticket's own requirements live in the active change `add-cloud-media-access`. This change adds one requirement beside them and modifies none. Archive `add-cloud-media-access` first, so that the canonical gateway spec defines a ticket before it gains this requirement. `tasks.md` holds that step.

### D9. Schema releases move to a protected job

A new workflow runs on every push to `main` and by hand. It runs in a protected environment whose branch rule accepts only `main`. The schema-owner connection string is that environment's secret. The job:

1. Checks out the tip of `main` as it stands when the run starts, whatever commit started the run, and installs its dependencies.
2. Reads the tip once more, after the install and just before it applies. If `main` moved in between, the job applies nothing: the push that moved it started a run of its own, which applies the new tip.
3. Runs `scripts/migrate.ts`, which applies the pending migrations and then the grants script.
4. Records a schema release for the tip. It records as superseded the tip's first-parent ancestors, up to 100, that have no row. An ancestor that already has a row keeps it. A gap longer than 100 commits leaves its oldest commits without a row, and a build of one of them fails after its wait.

`schema_releases` holds one row for each commit, with a status of `released` or `superseded`. A row is written once and never changes: the job inserts and never updates. A restarted run of a released commit therefore leaves it released. A guard refuses every write to the table unless the schema owner runs it, and the web app's role holds select only.

A concurrency group lets one run proceed at a time and keeps only the newest waiting run. A restart of an old run can therefore replace the waiting run of a newer push. That is safe because every run releases the tip, not its own commit: the replacing run releases the newer commit, and a build of that commit finds its row. A dry run stays outside the group. It changes nothing, and inside the group it would displace the waiting run. Releasing the tip stops a restarted old run from applying an older grants script. The rule needs a run for every push to `main`, so the trigger has no path filter, and a test holds that. The group's `queue: max` setting would keep every waiting run in order, but a burst of pushes would then run one install after another before the newest tip, and a full queue cancels the newest run. The single waiting slot with a tip that each run resolves loses no push and runs fewer installs.

`scripts/migrate.ts` records a schema release only when its caller names a commit, as a full 40-character hash. The workflow names its own. A local run, the test job and the end-to-end job name none and record nothing. An operator's run by hand names the commit it applies.

**The job's exposure.** The job runs code from `main` with the schema-owner credential, so it keeps that credential narrow:

- The secret is an environment variable of the migrate step only. No other step sees it.
- Dependencies install with `npm ci --ignore-scripts`, so no package's install script runs.
- Every action is pinned to a commit, not to a tag.
- The environment has no required reviewer. The operator already authorises each merge, and a second click would add a wait without a second person.

Who starts a run does not matter. A run can only apply the tip of `main`: the branch rule refuses other branches, and the job checks out the tip whatever commit started it. What matters is which code a run executes, and who can change the rules. A test holds the first rule below, and the rollout reads the others:

- **Only this workflow names the environment, and it starts only on a push to `main` or by hand.** A run that starts on `pull_request_target` or `workflow_run` carries `main` as its ref, so the branch rule accepts it. Such a run can check out a pull request's code. No workflow does so today, and a test that reads the workflow files keeps it so. When that test fires wrongly, a new workflow that needs the environment or another event fails CI until the test names it. Its author pays one reviewed edit.
- **The ruleset on `main` names no bypass actor.** A bypass actor could push a commit that the merge queue never checked, and the job would run it with the credential.
- **Administrators cannot bypass the environment's rules.** GitHub allows that bypass by default. Whether it also lifts the branch rule is not verified, so the rollout turns it off.
- **No installed app holds the administration right on the repository.** That right can edit the ruleset and the environment.
- **A self-hosted runner, if one is needed, sits in a runner group that only this workflow may use.** On a public repository, any other workflow that reached the runner could run a pull request's code inside the database's network.

**The build.** The `vercel-build` script stops migrating. In a production build it reads the row for its own commit through the web app's role:

- `released`: the build continues.
- `superseded`: the build fails at once and says that a newer commit carries the release.
- no row yet: the build waits up to 15 minutes and then fails.

A missing table and a refused select both count as no row yet. The merge commit's build starts before the migration creates the table, and before the grants script gives the select right. When that reading is wrong, because a grants change has removed the select right for good, each production build waits 15 minutes and then fails, instead of failing at once. The operator pays the wait, and the previous deployment keeps serving.

The previous deployment keeps serving after a failed build, as it does today. A production build that carries no commit identifier fails the check. The script keeps today's check that the control-plane key is present. One variable, `SKIP_SCHEMA_RELEASE_WAIT`, lets the operator ship one build without the check during an incident. It replaces `SKIP_VERCEL_MIGRATE`.

**What the check proves.** It proves that the schema is at least as new as the build. It does not prove that the schema is not newer. A rebuild of an older released commit passes, and its log says that a newer schema release exists. D10's rule covers one release back; an older rebuild is the operator's decision.

The check runs in every production build on the platform: a push, a redeploy and a deploy hook. It does not run for a deployment that was built elsewhere and uploaded, for a promotion, or for an instant rollback. None of those runs the build script. Each needs the platform's deploy credential or the operator's dashboard. The runbook therefore asks the operator, before such a deployment serves, for a schema release of its commit or of a newer one, and for the compatibility check when the commit is older than the newest release.

Alternatives:

- **The platform's deployment checks.** The platform can hold a production deployment's promotion until a GitHub check passes. That would remove the table and the wait. Its documentation gives a one-click bypass and does not say how a check applies to a redeploy. The setting also lives in the dashboard, where no test in this repository can prove it. The table stays.
- **The workflow builds and promotes the deployment.** This needs a deploy credential in the workflow and turns Git deploys off.
- **The build checks `schema_migrations`.** The web app's role holds nothing on that table. File names also do not show that the grants script ran for this commit.
- **A fallback that migrates in the build while the credential is still present.** It would keep a path that uses the schema-owner credential in the build script.

Whether a hosted runner can reach the migration address is not verified. The rollout checks it before the merge. If it cannot, the job needs a runner inside the database's network.

### D10. Ordering and compatibility

The order for each commit is: migrations, grants, schema release, build, serve. New code never serves before its schema.

The release that is already serving meets the new schema and the new grants during the build. It also meets them after an instant rollback. So each migration and each grants change stays compatible with the previous release. That is today's unwritten rule, and it is now a requirement.

The previous release runs under the new rights and guards. The proof runs the existing flows as the web app's role. The ticket table exists before the web app writes to it, and the gateway requires it last.

Service credential issuance is an operator action. Migration 0132 can refuse an ineligible cell or detect the lock conflict described in D5. The previous release can report either as HTTP 500. The new release reports the ineligible cell as 409 and the lock conflict as a retryable 503. Keep issuance paused while the previous release serves against 0132, during both rollout and instant rollback.

### D11. The schema-owner credential is removed, then rotated

Removing a variable from the web deployment does not remove copies. An earlier deployment keeps the values it was built with, and the old runbook procedure pulled production variables into a local file. The operator therefore rotates the schema-owner credential after removing it. The new value lives in the protected environment and in the operator's own secret store.

Preview and development environments must hold no credential for the production database. Whether they do today is not verified. The rollout reads each variable's host and database name, without printing a secret, and replaces and rotates any that name production.

### D12. Reading the log

A log that nobody can read cheaply proves nothing. Two readers exist, and each one reads a bounded range of the log.

**The audit role.** A new role, `substrate_audit`, reads the log without the schema-owner credential. It holds select on the log and on the columns that its checks compare, and no other right. The grants script grants this when the role exists, as it does for the gateway's role. The operator creates the role in the rollout.

**The runbook's checks.** Each log read uses a bounded range or an indexed lookup. The checks are:

- credential rows created in the period that have no record;
- records in the range whose database role is not the web app's role and that are not backfilled;
- records in the range whose user is not the tenant's owner;
- triggers of this change that are missing or disabled;
- roles other than the owner that hold the trigger right on a table in the schema;
- roles that the web app's role is a member of;
- rights that the web app's role holds on the log, `schema_releases`, ticket rows and, table-wide, the locked tables beyond what the grants script gives it;
- create rights that a role other than a superuser, the schema owner or `pg_database_owner` holds on the database or on a schema outside `pg_catalog` and `information_schema`, and schemas that a role other than the schema owner, the bootstrap superuser or `pg_database_owner` owns.

**Credential coverage.** The on-demand check reads one primary-key page from one credential table at a time. It applies the time window after taking the page, so a quiet interval does not make PostgreSQL scan past the page. A sweep checks rows with creation times at least an hour old. That closed cohort lets the primary-key cursor advance without a long-lived database snapshot. A transaction open for more than an hour or an explicitly backdated credential can fall outside this check. The next sweep repeats the last hour. The log lookup excludes records older than the credential. Reuse with the same creation time cannot be distinguished. The audit role's grants stay narrow. The owner reads the migration time once; the check clips its lower edge to that time and the retention floor and reports an unverified gap if retention overtook the checkpoint.

**Recorded issuances.** The recorded-issuance checks use a separate numeric checkpoint and a fixed greatest identifier for the sweep. Each pass reads one new page through the primary key. It also checks identifiers at or below the checkpoint whose transaction-start time falls within the previous snapshot's replay window. The replay uses the partial time index and excludes the backfill. The backfill committed together and is covered by the new pages. Identifier order need not match transaction-start order. An uncommitted record therefore stays eligible for the next replay even if a later identifier has an earlier timestamp. The replay covers transactions open for up to one hour. Longer transactions can fall outside it. A checkpoint advances only after the queries succeed.

**One tenant's records.** An index on `tenant_id` with `id` lists one tenant's issuances, newest first, a page at a time. That is the read for an incident and for an owner who asks who held access. Without the index, it would scan the whole log.

### D13. Each change of a server's image writes a line

The image decides which program a cell runs, and a program reads the cell's whole memory. A login for another person is one way to that memory. A changed program is the other way, so it gets the same kind of record.

Three tables name an image, in four columns. Each one has recording triggers that write to one table, `exomem_cloud_image_changes`:

| `subject` | Column | Who changes it |
|---|---|---|
| `cell_desired` | `exomem_cloud_cells.desired_image` | the web app's role, for one cell |
| `release` | the `cell_image` row of `exomem_cloud_settings` | the web app's role, for every cell without an image of its own |
| `last_good` | `exomem_cloud_rollout.last_good_image` | the controller's role; each such cell follows it while a rollout is paused |
| `cell_observed` | `exomem_cloud_cells.observed_image` | the controller's role, which reports what the cell runs |

A line holds its time by the database clock, the subject, the cell for the two cell subjects, the old image, the new image and the role that connected. An update that leaves the image as it is writes none. The release row is matched by its key, so a row that is renamed to or from `cell_image` writes a line too.

**The same protection as the issuance log.** The recording function belongs to the schema owner and runs as it, with the pinned path of D5, and `PUBLIC` holds no execute right on it. The owner guard refuses every insert, update, delete and truncate by any other role, whatever rights that role holds. The web app's, the controller's and the gateway's roles hold no right on the table. The audit role and the observer (D14) read it.

**It fails closed, and never silently.** When a line cannot be written, the image change fails in the same transaction, and the error names the record's table. The cell keeps the image that it has and keeps serving. A failed release request answers an error to the operator or to the release job, and no image setting changes. A failed report by the controller is an error in the controller's pass, and the row's observation time stops moving, which the operator view shows. The opposite choice would let the change pass without its line. That is the one event that this record exists to exclude, and nothing would show it. The cost of a wrong firing is a release that waits, and an operator who reads stale status for the cells whose image just changed, until the schema owner disables the trigger with the statement in the runbook. An update that changes no image never runs the function, so it cannot fail this way.

**No prune.** A release normally writes one line for each cell and a few for the fleet, so the table grows with releases and not with use. A line holds no identifier of a person, and the database keeps the cell's own row for as long. A later retention limit takes a migration.

**No lines for the past.** The migration writes no line for the images that exist when it runs. Each first change names the old image.

Recording in the release route was weighed. It would miss a statement that does not pass through the route, which is the case that matters. The existing `exomem_cloud_image_history` lists the images that were released, and the web app's role can insert into it, so it is no evidence.

### D14. Daily checks read the database through a role that can write nothing

The daily checks read cell states, images, error codes and queue counts. No existing role fits them: a check that runs as a service role or as the schema owner can also write, and it can read more than it needs. A new role, `substrate_observer`, holds select on named columns and no other right.

**What it reads.** The grants script lists the columns:

- each cell's state, image, error code, hold, size, last backup time and custody observation;
- the settings, the rollout row, the node capacity, the image history and the record of image changes;
- the applied migrations and the schema releases;
- the alert transitions and the health proofs;
- state, attempts, times and error codes of the two e-mail queues, and of exports and imports.

**What it does not read.** It reads no tenant or person identifier, e-mail address, network address, link, payload, wrapped key, grant or digest. The list names columns and never a whole table, so a column that a later migration adds stays closed until a reviewed change names it. A cell identifier is opaque, and the observer holds no right on a table that maps it to a person. The custody observation is one JSON value that the controller writes. It holds modes, times, volume identifiers and storage facts today. The database cannot check its keys, so a change that puts anything private into it must take it out of this list first. The same holds for a new settings key.

**It can write nothing.** On every run the grants script first takes back every right that the role holds on the schema's tables, sequences and functions, and then grants the list. A hand-typed grant lasts until the next run. No owner-rights function in the schema is open to it. Some functions stay open to `PUBLIC`; they run with the caller's rights, so for this role they can write nothing.

**What the grants cannot close.** PostgreSQL gives every login three things: temporary tables in its own session, notifications, and large objects that it creates itself. None of them touches the schema's data, and no code of ours reads them. The operator also sets the role's transactions to read-only by default, which stops an accidental temporary table or large object. The role can switch that setting off, so the grants are the protection and the setting is not.

**Why not the audit role.** That role reads which person holds which credential, by identifier. A daily check needs none of that.

A database without the role passes the grants step, as for the other roles.

## What the claim does not cover

The claim is: the database records every credential that the gateway admits from the account service, in a log that the account service cannot alter. Those credentials are OAuth access and refresh tokens, token families, service credentials and download tickets. The same log records every browser session of the web app. These limits belong beside it wherever it is published.

1. **Issuance itself, and moving an app.** The account service signs users in. It can sign in as any account and issue a credential. It can also hand a connected app a credential for another tenant: at the app's next refresh, or at once by replacing the app's token row (D3). The log records each such insert. It cannot tell one from the owner's own action, and the record does not name the app's owner.
2. **Operation grants.** The account service signs export, import and deletion grants. The issuance log does not record them. Migration 0120 records each owner export, import operation grant and cell deletion for its cell, in `exomem_cloud_issued_entries`, which the cell's access log lists. The grants script gives the web app's role select only on that table. No guard of this change covers it, and the schema owner can disable its triggers. The web app's role can insert an export row with its grant. It cannot delete that row, and it holds no update right on the grant column. It can update an import's grant column. It can write a cell's deletion grant once: the trigger of migration 0084 refuses to replace or clear a stored deletion grant.
3. **Content that passes through the web app.** Home's viewer reads memory through the web app. The web app sees what an owner views there. A changed web app needs no session of its own for that, so the log does not show it.
4. **Cell images.** The account service's operator interface still sets the image that a cell runs. The database records each such change (D13), and it does not prevent or judge one. Whoever administers the servers can start another program without the database. The controller then reports the image that it finds, and that report writes a line. The record trusts the controller for it.
5. **What a grant allows.** The account service can change a grant's scopes. It can change an app's stored attributes, such as its name, its redirect addresses and whether it is enabled. The grant's tenant, user and app stay fixed.
6. **Suspension and blocks.** The account service sets a tenant's status and can add or remove an account block.
7. **The schema owner, the trigger right and the create right.** Whoever holds the schema-owner credential, administers the database server, or lands a commit on `main` can change the lock and the log. So can a role that holds the trigger right on a table in the schema, or a create right on the database or on a schema (D2). So can an administrator of the repository: they can edit the protected environment or the ruleset and run code with the schema-owner credential without landing a commit. The rollout turns off the administrators' bypass of the environment's rules, which narrows that path but does not remove it. Each change through `main` is a public commit.
8. **Retention.** The log keeps a record until 90 days after its credential expires. A token family's record ends earlier when the family is revoked or its row is deleted. A service credential, which has no expiry, ends the same way. The session policy sets a token family's expiry: 365 days from sign-in by default, at most 730. It sets a refresh token's expiry from its idle window, 30 days by default, at most 90, never past its family's expiry. The database bounds no expiry, so a role that writes a far expiry only lengthens retention. Deleting an account's last cell that is not deleted revokes its service credentials in the database, so after the deletion a token family's record and a service credential's record last 90 days. The migration revokes the credentials of accounts that were deleted before it, so no record stays open. An access token's, a refresh token's and a browser session's record last until 90 days after its own expiry. The longest window after deletion is the refresh token's idle bound plus 90 days: 120 days by default, 180 at most. No flow but the schema owner deletes a record, and deleting an account does not.
9. **Use, revocation and deletion.** The log records issuance only. It does not say when a credential was used, revoked or deleted.
10. **The gateway's own keys.** The gateway signs cell tokens, upload capsules and the keys of agent download tickets with its own keys. In this repository only gateway code loads them. Other services may hold them, and this change does not record what they sign. The rollout checks that no web deployment environment holds those keys.
11. **Credentials that the web app admits itself.** The web app issues and checks the possession grants and sessions of the access record (`exomem_cloud_access_grants`, `exomem_cloud_access_sessions`), recovery sessions, and the links and codes that lead to a sign-in. The gateway admits none of them, and the log records none. None of them opens a memory without a browser session, which the log records. The web app also decides what each of its pages asks for, so the log proves a session's start and not that each page asked for one.
12. **Reviewer credentials.** The web app's role keeps update rights on every column of `exomem_marketplace_reviewer_credentials`. An existing guard fixes only its lineage columns: kind, candidate, assignment, assignment generation, staged client release and OAuth client. The role can therefore clear a reviewer credential's revocation time and revive it. The gateway then admits that credential's unrevoked families and tokens again. Their records exist from their inserts.
13. **Detection is manual.** The operator runs the runbook's checks on demand. Nothing schedules them yet. The first check reads the six credential tables in full, because none has an index on `created_at`. Detecting a disabled recording trigger, a grant mismatch or a credential without a record is therefore best-effort until a scheduled job runs the checks. That job needs an index on `created_at` or a different first query, which is a later step.

## Risks / Trade-offs

- **A flow that the inventory missed changes a fixed column.** → It fails in production from the merge, because the lock has no switch. The proof runs every flow in the inventory as the web app's role. The schema owner's emergency statement restores the flow, and a commit makes the fix durable.
- **The recording trigger fails in production.** → Every token insert fails. The proof runs each insert path through the trigger, and the runbook names the statement that disables it. Disabling it suspends the claim, and the runbook says so.
- **The second migration blocks writes to six tables while it writes the older rows' records.** → Sign-in, token issue, refresh, the Home mint, revocation and cell changes wait for that transaction (D5). Its length grows with the rows that its backfill reads. The rollout reads that count before the merge, with the query of task 7.4.
- **The image record fails in production.** → An image change fails and the cells keep running as they are. The error names the record, and the runbook names the statement that disables it (D13).
- **A migration meets its lock timeout or a deadlock.** → The job fails and records no schema release, so the build does not deploy. The operator starts the job again. If the production build already failed after its 15-minute wait, the operator redeploys it once the job is green, because nothing rebuilds it.
- **A hand-typed grant gives a role the trigger right.** → The lock does not hold against that role until the grants script runs again. The runbook's checks list the grant.
- **A hand-typed grant gives a role other than the owner a create right.** → The role may then reach code that runs as the schema owner (D2). The grants script does not revoke the right. The runbook's checks list the right and any schema the role created, and the operator revokes the right and drops the schema.
- **The migration job cannot reach the database, or the CI service is down.** → Builds fail after the wait and the previous deployment serves. The operator runs `scripts/migrate.ts` by hand with the credential from the operator's secret store, which also records the schema release.
- **The log grows faster than the estimate.** → The retention bounds it, and the prune can delete about ten times the estimated insert rate. The runbook gains a size check.
- **The log is a record of activity times.** → It holds opaque identifiers only, and the retention bounds it. The privacy page must name it. See Open Questions.
- **The gateway release rolls too early.** → A ticket signed before the web release is refused for the rest of its life. The owner asks for the download again. The task states the wait.
- **Each deploy waits for the migration job.** → A deploy takes longer by the job's run time. The job installs dependencies and connects once.
- **The schema owner's exemption hides a broken flow in ordinary tests.** → Most suites run as the role that owns the schema, so a guard never refuses them. Only the suites that connect as the web app's role prove the flows.
- **Nothing runs the D12 checks.** → The operator runs the runbook's checks on demand. Nothing schedules them yet, so detecting a disabled recording trigger, a grant mismatch or a credential without a record is best-effort until a scheduled job runs them. The first check reads the credential tables in full, so that job needs an index on `created_at` or a different first query. It is a later step.

## Migration Plan

`tasks.md` holds each step with its evidence. The order matters:

1. Before the merge, the operator creates the protected environment and its secret, and creates the audit role. The operator confirms that the job's runner can reach the migration address, and reads the repository settings and the database facts that the lock depends on.
2. The operator approves the merge. The job applies the migrations and the grants. The lock and the log are in force from that moment, and the web app starts to store ticket rows.
3. The operator reads the log and runs the flows once against production.
4. The operator removes the schema-owner credential from every web deployment environment, rotates it, and checks the preview and development variables. The operator then starts the migration job once more, not as a dry run, and reads the rights of the web app's role.
5. The operator rolls no gateway image for at least one day after step 2. The operator then rolls the gateway release that requires ticket rows.
6. The evidence goes to the owner of the privacy page text.

Rollback:

- **A flow fails under the lock.** The schema owner runs the emergency statement from the runbook. A commit then fixes the grants script or the guard.
- **A revert before step 4.** The revert restores the build-time migration, and its build applies the earlier grants script. The web app's role regains update and delete on every table, the new ones included. It gains no trigger right, because that script grants none. The guards still refuse a change to a fixed or one-way column and a delete of an identity row. They also refuse every write to the log and to `schema_releases`, and every update of a ticket row. The migrations' tables and triggers stay.
- **The earlier grants script returns between steps 2 and 4.** Two builds can apply it. The first is the in-flight production build of the commit before this change: it waits on the migration job's advisory lock, then applies the earlier grants script after the job's own. The second is a redeploy of an earlier commit. Each leaves the web app's role with the wide state, the log included. A dry run applies no grants. The non-dry run in step 4 (task 7.7) restores the narrow rights, and the runbook's check of the role's rights lists any that remain. Step 4 follows step 2 closely for that reason.
- **After step 4.** The earlier build script cannot migrate. With no schema-owner connection string, it falls back to the web app's connection string, which holds no right on `schema_migrations`, and the build fails. A revert of this change is then a fix forward through the migration job. A promotion of an existing deployment still works, because it runs no build.
- **The gateway.** Roll the gateway back to its previous image before the web app goes back past this change (D8).

## Open Questions

Each question has a default that this design already uses.

1. **Retention.** The design keeps a record until 90 days after its credential expires or, for a service credential, ends. A longer period keeps evidence for longer. It also keeps a finer record of when each account was active, and costs storage in proportion. The period becomes part of the public claim. If size is the concern, the larger lever is the Home mint on every 30-second poll. The non-goals leave that mint out of this change, and a later change can take it. Cutting retention is not the cheaper fix: it removes evidence for every kind of credential, while changing the mint rate shrinks only Home's records.
2. **The migration job's runner.** A hosted runner may not reach the migration address. The choice is then a runner inside the database's network, or opening the address to hosted runners. The first keeps the address closed. It adds a machine to maintain, and a runner group that only this workflow may use.
