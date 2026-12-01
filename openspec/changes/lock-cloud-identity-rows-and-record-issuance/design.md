## Context

Substrate runs on four database roles. `substrate_owner` owns the schema and runs migrations. `substrate_app` is the web app's role. `exomem_gateway` and `exomem_cellctl` are the gateway's and the controller's roles. This document calls them the schema owner, the web app's role, the gateway's role and the controller's role.

These facts were read from the code at commit `0319e15c`:

- `scripts/exomem-cloud-grants.sql` gives the web app's role select, insert, update and delete on every table in the schema, on every run. It narrows only the Cloud cell, import, export and image tables. The gateway's role holds column-scoped select on the OAuth tables.
- The gateway resolves a bearer in one statement (`findCloudOAuthAuthority`). It finds the token row by a plain SHA-256 digest of the secret. It takes the tenant and the user from the grant row, not from the token row.
- No row is written when a credential is issued, apart from the credential row itself. No trigger fires on a token insert.
- `vercel-build` runs `scripts/vercel-maybe-migrate.ts`, which applies migrations with the schema-owner credential and then the grants script. The release that is already serving meets the new schema while the build runs.
- `scripts/migrate.ts` connects with `DATABASE_MIGRATION_URL`: the connection pooler's session-mode entry, with the schema owner's credential. This document calls that address the migration address.
- No statement in `src` deletes a grant, client, tenant, user or service credential. Every revocation statement keeps a time that is already set.
- The reconcile job runs every minute. Its OAuth maintenance deletes at most 500 rows of each kind for each run.

Load target: `openspec/project.md` records 10,000 tenants. Neither `docs/runbooks/exomem-cloud-operations.md` nor the `exomem-hosted-mcp-oauth` spec records a latency budget for the Home token mint or the token endpoint. The only database-time figure they record is the client partition check, under one millisecond. D7 sets the same bound for the work that this change adds.

## Goals / Non-Goals

**Goals**

- The database records every credential that the web app issues, and the web app's role cannot alter the record.
- The web app's role cannot change an existing credential row's identity, cannot revive a revoked credential, and cannot delete an identity row.
- These controls hold whatever rights a grants script gives the web app's role.
- No web deployment environment holds a credential that can remove those controls.
- Every flow that exists today keeps working, on the release that serves during a deploy too.

**Non-Goals**

- Preventing issuance. The web app signs users in, so it can issue a credential for any account. The log records that it did.
- Covering what the web app does with keys it holds for other purposes. The section "What the claim does not cover" lists each case.
- Reducing how many tokens Home mints. Home mints one token for each tool call. That is the log's largest source, and it stays.

## Decisions

### D1. The lock and the log cover everything the gateway admits

The stated problem was OAuth tokens. The gateway admits five kinds of credential, and each one reaches a tenant through rows that the web app's role can write today:

| Credential | What the gateway reads | How it reaches the tenant |
|---|---|---|
| Access token | the access token row by digest | token family, then grant |
| Refresh token | nothing; the token endpoint reads it | token family, then grant |
| Token family (login) | the family row by identifier | grant |
| Service credential | the service credential row by digest | the row's own tenant |
| Download ticket | a signed ticket that names a token family and a grant | grant |

A lock on access tokens alone would leave three silent paths. The web app's role could insert a service credential for any tenant. It could rewrite a service credential's digest or tenant. It could sign a download ticket against any live Home token family, with no insert at all. The lock and the log therefore cover all five kinds, and D8 gives the download ticket a row.

A refresh token never reaches the gateway. It is recorded and locked anyway, because the claim says "every credential" and the cost is one record for each rotation.

### D2. Column rights deny the web app's role; guards hold when the rights fail

The grants script gives the web app's role these rights on every run:

| Table | Changeable columns | One-way columns | Delete |
|---|---|---|---|
| `exomem_oauth_grants` | `scopes`, `refresh_allowed`, `authorization_transaction_id`, `updated_at`, `revoked_at`, `client_context_override` | `revoked_at` | removed |
| `exomem_oauth_token_families` | `revoked_at`, `revoked_reason` | `revoked_at` | kept |
| `exomem_oauth_access_tokens` | `revoked_at` | `revoked_at` | kept |
| `exomem_oauth_refresh_tokens` | `consumed_at` | `consumed_at` | kept |
| `exomem_cloud_service_credentials` | `revoked_at`, `revoked_by_principal_digest` | both | removed |
| `exomem_oauth_clients` | every column except `id` and `client_id` | none | removed |
| `exomem_tenants` | every column except `owner_user_id` | none | removed |
| `exomem_users` | every column | none | removed |

The first five tables are column-locked: every column outside the changeable list is a fixed column. That includes the reviewer and candidate columns, which the gateway's lookup also reads.

The changeable lists come from an inventory of every statement in `src` that writes these tables. No flow needs a column outside its list.

Column rights are the first control, because the database enforces them before any code runs. They are not enough alone. The grants script of an earlier release gives the web app's role update and delete on every table. A revert applies that script. So does a rebuild of an earlier commit while the web deployment still holds the schema-owner credential.

A guard is a trigger that refuses a statement unless the schema owner runs it. Guards do not depend on the grants script. They do three jobs:

- **Fixed columns.** On a column-locked table, a guard refuses a change to any fixed column. On clients and tenants, it refuses a change to the columns that the table above excepts.
- **One-way columns.** A guard refuses a change to a revocation or consumption value that is already set. Every revocation statement today either keeps the old value or filters on an empty one.
- **Deletes.** On grants, clients, tenants, users and service credentials, a guard refuses a delete and a truncate.

Every guard function is built the same way:

- The schema owner owns it. It runs with the caller's rights, because it must see who the caller is.
- It sets `search_path = pg_catalog, pg_temp`. PostgreSQL otherwise searches temporary tables before every schema, and any role can create a temporary table.
- It reads the old row, the new row and the table's owner in `pg_catalog`. It reads no table that a role could shadow, and none that the caller could lack rights on.
- It refuses when `current_user` is not the table's owner.

The schema owner is exempt for three reasons. Foreign-key actions run as the table's owner: a deleted transaction or reviewer credential clears its reference on a grant, and a deleted token family removes its tokens. Test fixtures and an operator's repair run as the schema owner. The schema owner can also drop any trigger, so a guard against it would prevent nothing.

One foreign-key action changes a fixed column for the web app's role. The web app's role can delete a reviewer credential row that no token row names, and the action then clears the grant's reviewer reference. The grant becomes an ordinary grant for the same tenant and user. Limit 5 states this.

A `SECURITY DEFINER` function that the schema owner owns runs as the schema owner too, so each one is part of the lock. The schema has one today, the health proof of migration 0070, and it writes none of these tables. This change adds two, in D5 and D6.

A column-locked table has two lists: the changeable columns in the grants script, and the fixed columns in its guard. Each is the other's complement. A test asserts that every column of a column-locked table is in exactly one of them, so a new column forces a decision. One generic guard with a single allow-list was rejected: it would run on every update, and the Home mint updates a grant on every call.

Each guard on an update is a row-level `BEFORE UPDATE OF` trigger on a column list. PostgreSQL fires it only for a row that the statement updates, and only when the `SET` list names a listed column. The guard then refuses only when the value differs. An ordinary Home mint runs no guard: its retirement statement matches no row, and its upsert sets only `updated_at`.

Insert rights stay whole-table. An insert is the recorded operation, so a narrower insert list would close nothing.

Users and tenants lose delete for one reason: a grant's foreign keys cascade from both. Deleting a user or a tenant would delete its grants.

### D3. Token rows stay deletable, so a delete and an insert can replace one

The web app's role keeps delete on token families, access tokens, refresh tokens, codes and transactions. The scheduled maintenance deletes expired rows and rows revoked more than a day ago. The Home mint deletes its grant's expired tokens.

A delete followed by an insert can therefore replace a token row. The web app's role could delete a connected app's access-token row and insert a row with the same digest under another tenant's grant. The app's existing secret would then reach the other tenant's cell. The insert writes a record that names the other tenant. Nothing in that record names the app's owner.

Two ways to close this were weighed and rejected:

- **Refuse a digest that the log has already recorded.** The log would then hold digests. It would also need a unique index over the whole retention. A digest lands at a random place in that index, so each token insert at the load target would read a page that is not in memory.
- **Refuse a delete of a row that is still live.** A revoked row must stay deletable, and the web app's role may revoke. Revoke, delete and insert would still work.

Neither removes the outcome. The account service answers each app's refresh request, at most 60 minutes later. It can hand the app a token for another tenant there, through an ordinary recorded insert. Limit 1 states this.

### D4. The lock has no switch

The lock and the log are in force from the moment the migration and the grants script apply. Nothing arms or disarms them. Relaxing either one takes a migration or a grants change, which is a reviewed commit on `main` like any other.

An earlier draft kept an owner-only state row that the operator could flip from the migration job. The lock could then lift with no commit and no record. While it was lifted, the web app's role could have falsified records after the fact. The state row is gone.

Three things follow:

- The merge is the step that applies the lock to production. The operator approves it as that.
- The proof before the merge carries the weight. It runs every flow as the web app's role, on the real rights and guards.
- The schema owner keeps an emergency path: one statement that grants a column or disables a trigger. The runbook names each statement and what it suspends. A hand-typed grant lasts until the next run of the grants script. A disabled trigger stays disabled, so the runbook's checks list every trigger of this change that is missing or disabled.

The existing test suites set up fixtures as the role that owns the schema, so the guards do not change them. A suite that changes a fixed column or deletes an identity row through the web app's role moves that step to the schema owner.

### D5. The issuance log

Two existing options were checked first. `exomem_audit_events` exists and has no writer. It describes operations, with an outcome and size buckets, and has no column for a credential, grant, token family or user. Its two indexes would also add work to every token insert. The `pgaudit` extension writes statements to the server's log file. That needs server-level installation, and a reader cannot query the file beside the rows it describes. A table with a trigger is the smaller mechanism.

One table, `exomem_cloud_issuance_log`, holds one record for each credential insert:

| Column | Meaning |
|---|---|
| `id` | identity column, in insert order |
| `recorded_at` | the database clock when the record was written |
| `credential_kind` | `access_token`, `refresh_token`, `token_family`, `service_credential` or `download_ticket` |
| `credential_id` | the credential row's identifier |
| `grant_id`, `family_id`, `client_id` | as the credential row names them, or read through its token family |
| `tenant_id`, `user_id` | read from the grant, or from the service credential's own tenant |
| `expires_at` | the credential's expiry, or empty when it has none |
| `database_role` | the role that connected (`session_user`) |
| `backfilled` | true only for a record that the migration wrote for an older row |

The five kinds are a closed set that this schema fixes: one for each table that has a recording trigger. A check constraint holds them.

The five credential tables hold token families, access tokens, refresh tokens, service credentials and download tickets. An `AFTER INSERT` row trigger on each one calls one recording function. The schema owner owns it. It is `SECURITY DEFINER`, because it writes a table on which its caller holds nothing. It sets `search_path = pg_catalog, pg_temp`, qualifies every name with the schema, and is created through `current_schema()`. A temporary table cannot redirect its read of the grant or its write to the log.

**The log refuses every other writer.** A guard on the log refuses an insert, update, delete and truncate unless the schema owner runs it. The recording function and the prune function run as the schema owner, so their writes pass. The web app's, the gateway's and the controller's roles also hold no right on the log. The migration revokes those rights in the transaction that creates the table, because default privileges would grant them. The grants script repeats the revoke on every run. The guard is what holds when an earlier grants script runs.

Other points:

- **No foreign keys.** A record outlives its credential row, and the insert stays cheap.
- **Identifiers only.** The log holds no token, digest, secret, principal, path or address. It fits the content-free telemetry requirement of the OAuth spec.
- **Tenant and user are copied.** The copy costs one primary-key read of a row that the same transaction has just touched. D12 uses it to read one tenant's records.
- **Existing rows.** The migration writes one record for each credential row that already exists. Those records are marked `backfilled`. Their `recorded_at` is the migration's time, not the issuance time, and their database role is the schema owner.
- **Order inside the migration.** The migration creates each recording trigger first and writes the older rows' records afterwards, in the same transaction. Creating the trigger locks the table against inserts until the commit. No row can then land between the two steps without a record. Token inserts wait while that transaction runs, and its length grows with the count of live credential rows.

The recording fails closed: when the record cannot be written, the credential insert fails. This prevents a credential that exists with no record, which is the claim itself. When it fires wrongly, sign-in and Home fail for every user until the schema owner disables the trigger with one statement. The proof in `tasks.md` runs every flow through the trigger before release, and the runbook names that statement.

### D6. Records are kept until 90 days after the credential expires

A record is deleted once its credential expired more than 90 days ago. A record with no expiry, which is a service credential's, is never deleted. A token family lives up to its session maximum, 365 days by default, so its record lives longer than that.

The expiry is safe to key on. It is set at insert and is a fixed column afterwards. A credential cannot be used after its expiry, so no usable credential loses its record early.

A prune function deletes the records. The schema owner owns it, and it is `SECURITY DEFINER` with the same `search_path` rule as the recording function. Each call deletes at most 10,000 records. The reconcile job calls it once a run, beside the OAuth maintenance, so it can delete 14.4 million records a day. D7 estimates 1.5 million new records a day at the load target. A backlog from a week without the job clears in about a day.

The web app's role may call the function at any time, and it still deletes only records past their retention. The 90 days is a constant inside the function, not a setting: changing it needs a migration, which is a public commit.

A btree index on `expires_at` serves the prune. The alternatives were worse. A partitioned log would make every token insert depend on partition upkeep. A block-range index would go stale as long-lived token family records pin old ranges.

### D7. Cost on the hot path, at the load target

A Home tool call runs about seven statements today. One checks the cell before the transaction. Inside it come the client lookup, the retirement of a stale grant, the grant upsert, the token family lookup, the delete of expired tokens and the token insert. A new token family adds one insert.

This change adds work to the token insert only:

- one read of the grant by primary key;
- one log insert with three index entries (`id`, `expires_at`, and `tenant_id` with `id`);
- one call of the log's guard.

Budget: this work adds less than one millisecond to the Home mint transaction. No budget is recorded for this path today (see Context), so this change sets one for its own work.

Volume, from constants in the code and one assumption:

- Home refreshes every 30 seconds for each visible tab, and each refresh mints one token.
- An interactive access token lives 60 minutes, so a connected app adds at most two records an hour.
- Assumption, not a recorded figure: each of 10,000 tenants keeps Home visible for one hour a day and runs two apps for eight hours.

That gives about 1.5 million records a day: 1.2 million from Home and 0.3 million from apps. About 137 million sit inside the retention. A record with its three index entries takes roughly 250 bytes, so the log holds about 35 GB at the load target. Home's two-minute tokens are four fifths of it. The row size is an estimate from the column list. Nothing here is measured, and the proof reports the measured size of a record.

The log also costs outside the request:

- Each record is written once and deleted once. At the load target that is about three million row changes a day in the write-ahead log.
- Each base backup grows by the log's size, and a restore takes longer in proportion.

Proof, on a disposable PostgreSQL:

- **Instrument.** `pgbench` runs the Home mint transaction's statements as a custom script, over generated data for 10,000 tenants. The same script runs with and without this change's triggers, five runs each, on the same machine and data.
- **Size.** The log holds 10 million generated records. That is enough, because every insert lands at the right edge of an index, or at the right edge of one tenant's range. The pages that an insert touches stay in memory at any log size.
- **Result.** The PR reports the median and the 95th percentile of the transaction's latency for both arms, and the write-ahead-log bytes for each mint. The median must rise by less than one millisecond.
- **Plans.** `EXPLAIN (ANALYZE, BUFFERS)` of one prune call shows that it reads only the records it deletes. The same output for each read of D12 shows an index range and no full scan.

### D8. A download ticket gets a stored row

A download ticket is a signed message that names a token family, a grant and a path digest. The web app signs it with a key that the gateway shares. No row backs it. A compromised web app could sign a ticket against any tenant's live Home token family and leave no trace.

The web app now stores one row for each ticket in `exomem_cloud_download_tickets`: an identifier, the token family, the grant, the path digest and the expiry. A recording trigger writes the issuance record.

- **Key.** A unique key covers the token family, the path digest and the expiry. The web app inserts with `ON CONFLICT DO NOTHING`. Two tickets with the same three values carry the same authority and share one row and one record.
- **Rights.** The web app's role holds select, insert and delete. The gateway's role holds select. A guard refuses every update unless the schema owner runs it.
- **No foreign key.** A row lives at most one day, and the gateway joins the token family when the ticket is used. The recording function reads the row's grant, so an insert that names no real grant fails.
- **Prune.** The scheduled maintenance deletes a bounded batch of expired rows, through an index on the expiry.

The gateway checks the signature as today and then requires the matching unexpired row. The check is one more condition in the statement that already resolves the ticket's login. A media request therefore makes no extra round trip, and each byte-range request costs one more index probe. A test counts the statements of a download request before and after.

The ticket format does not change. The row is found by the fields that the ticket already carries, so the gateway needs no new ticket version and the two releases need no flag:

1. The web release stores rows. The gateway in service ignores them.
2. The gateway release requires rows. It rolls at least one maximum ticket lifetime after the web release, which is one day.

A rollback runs the other way. Once the gateway requires rows, the gateway rolls back before the web app does. A web release from before this change stores no row, and the newer gateway would refuse every download.

The path digest stays in the ticket row, which the maintenance deletes after the ticket expires. It is not copied into the issuance log.

The gateway's upload capsule needs no row. The gateway signs it with its own key after it has authenticated a bearer.

The download ticket's own requirements live in the active change `add-cloud-media-access`. This change adds one requirement beside them and modifies none. Archive `add-cloud-media-access` first, so that the canonical gateway spec defines a ticket before it gains this requirement.

### D9. Schema releases move to a protected job

A new workflow runs on every push to `main` and by hand. It runs in a protected environment whose branch rule accepts only `main`. The schema-owner connection string is that environment's secret. The job:

1. Checks that its commit is the tip of `main`. If it is not, the job records the commit as superseded and applies nothing.
2. Runs `scripts/migrate.ts`, which applies the pending migrations and then the grants script.
3. Records a schema release for its commit. It records as superseded each commit between the previous schema release and its own.

`schema_releases` holds one row for each commit, with a status of `released` or `superseded`. A guard refuses every write to it unless the schema owner runs it, and the web app's role holds select only.

A concurrency group lets one run proceed at a time and keeps only the newest waiting run. The tip check stops a restarted old run from applying an older grants script.

`scripts/migrate.ts` records a schema release only when its caller names a commit. The workflow names its own. A local run, the test job and the end-to-end job name none and record nothing. An operator's run by hand names the commit it applies.

**The job's exposure.** The job runs code from `main` with the schema-owner credential, so it keeps that credential narrow:

- The secret is an environment variable of the migrate step only. No other step sees it.
- Dependencies install with `npm ci --ignore-scripts`, so no package's install script runs.
- Every action is pinned to a commit, not to a tag.
- The environment has no required reviewer. The operator already authorises each merge, and a second click would add a wait without a second person.

Three settings outside the repository complete this, and the rollout reads each one. The ruleset on `main` has no bypass actor. No installed app holds the right to start a workflow. A self-hosted runner, if one is needed, sits in a runner group that only this workflow may use.

**The build.** The `vercel-build` script stops migrating. In a production build it reads the row for its own commit through the web app's role:

- `released`: the build continues.
- `superseded`: the build fails at once and says that a newer commit carries the release.
- no row: the build waits up to 15 minutes and then fails.

The previous deployment keeps serving after a failed build, as it does today. A production build that carries no commit identifier fails the check. The script keeps today's check that the control-plane key is present. One variable, `SKIP_SCHEMA_RELEASE_WAIT`, lets the operator ship one build without the check during an incident. It replaces `SKIP_VERCEL_MIGRATE`.

**What the check proves.** It proves that the schema is at least as new as the build. It does not prove that the schema is not newer. A rebuild of an older released commit passes, and its log says that a newer schema release exists. D10's rule covers one release back; an older rebuild is the operator's decision.

The check runs in every production build on the platform: a push, a redeploy and a deploy hook. It does not run for a deployment that was built elsewhere and uploaded, for a promotion, or for an instant rollback. None of those runs the build script. Each needs the platform's deploy credential or the operator's dashboard.

Alternatives:

- **The platform's deployment checks.** The platform can hold a production deployment's promotion until a GitHub check passes. That would remove the table and the wait. Its documentation gives a one-click bypass and does not say how a check applies to a redeploy. The setting also lives in the dashboard, where no test in this repository can prove it. The table stays.
- **The workflow builds and promotes the deployment.** This needs a deploy credential in the workflow and turns Git deploys off.
- **The build checks `schema_migrations`.** The web app's role holds nothing on that table. File names also do not show that the grants script ran for this commit.
- **A fallback that migrates in the build while the credential is still present.** It would keep a path that uses the schema-owner credential in the build script.

Whether a hosted runner can reach the migration address is not verified. The rollout checks it before the merge. If it cannot, the job needs a runner inside the database's network.

### D10. Ordering and compatibility

The order for each commit is: migrations, grants, schema release, build, serve. New code never serves before its schema.

The release that is already serving meets the new schema and the new grants during the build. It also meets them after an instant rollback. So each migration and each grants change stays compatible with the previous release. That is today's unwritten rule, and it is now a requirement.

This change obeys it. The lock changes no statement, so the previous release runs under the new rights and guards. The proof runs the flows as the web app's role for that reason. The recording triggers are invisible to callers. The ticket table exists before the web app writes to it, and the gateway requires it last.

### D11. The schema-owner credential is removed, then rotated

Removing a variable from the web deployment does not remove copies. An earlier deployment keeps the values it was built with, and the old runbook procedure pulled production variables into a local file. The operator therefore rotates the schema-owner credential after removing it. The new value lives in the protected environment and in the operator's own secret store.

Preview and development environments must hold no credential for the production database. Whether they do today is not verified. The rollout reads each variable's host and database name, without printing a secret, and replaces and rotates any that name production.

### D12. Reading the log

A log that nobody can read cheaply proves nothing. Two readers exist, and each one reads a bounded range.

**The audit role.** A new role, `substrate_audit`, reads the log without the schema-owner credential. It holds select on the log and on the columns that its checks compare, and no other right. The grants script grants this when the role exists, as it does for the gateway's role. The operator creates the role in the rollout.

**The runbook's checks.** Each check takes a range of record identifiers and reads only that range, through the primary key. The operator keeps the last identifier checked and starts the next run there. The checks are:

- credential rows created in the period that have no record;
- records in the range whose database role is not the web app's role and that are not backfilled;
- records in the range whose user is not the tenant's owner;
- triggers of this change that are missing or disabled.

The first check reads the credential tables' rows of the same period. Those tables hold live rows only, so that read is bounded by the count of live credentials.

**One tenant's records.** An index on `tenant_id` with `id` lists one tenant's issuances, newest first, a page at a time. That is the read for an incident and for an owner who asks who held access. Without the index, it would scan the whole log.

## What the claim does not cover

The claim is: the database records every credential that the account service issues for a cell, in a log that the account service cannot alter. These limits belong beside it wherever it is published.

1. **Issuance itself, and moving an app.** The account service signs users in. It can sign in as any account and issue a credential. It can also hand a connected app a credential for another tenant: at the app's next refresh, or at once by replacing the app's token row (D3). The log records each such insert. It cannot tell one from the owner's own action, and the record does not name the app's owner.
2. **Operation grants.** The account service signs export, import and deletion grants. Each is stored in its own row, not in this log. An export's grant is written once and the web app's role cannot change it. An import's and a deletion's grant is a column that the web app's role can update.
3. **Content that passes through the web app.** Home's viewer reads memory through the web app. The web app sees what an owner views there.
4. **Cell images.** The account service's operator interface sets the image that a cell runs.
5. **What a grant allows.** The account service can change a grant's scopes, and can turn a reviewer's grant into an ordinary one (D2). It can change an app's stored attributes, such as its name, its redirect addresses and whether it is enabled. The grant's tenant, user and app stay fixed.
6. **Suspension and blocks.** The account service sets a tenant's status and can add or remove an account block.
7. **The schema owner.** Whoever holds the schema-owner credential, administers the database server, or lands a commit on `main` can change the lock and the log. Each change through `main` is a public commit.
8. **Old records.** A record is deleted 90 days after its credential expires.
9. **Use, revocation and deletion.** The log records issuance only. It does not say when a credential was used, revoked or deleted.
10. **The gateway's own keys.** The gateway signs cell tokens and upload capsules with its own keys. In this repository only gateway code loads them. Other services may hold them, and this change does not record what they sign. The rollout checks that no web deployment environment holds those keys.

## Risks / Trade-offs

- **A flow that the inventory missed changes a fixed column.** → It fails in production from the merge, because the lock has no switch. The proof runs every flow in the inventory as the web app's role. The schema owner's emergency statement restores the flow, and a commit makes the fix durable.
- **The recording trigger fails in production.** → Every token insert fails. The proof runs each insert path through the trigger, and the runbook names the statement that disables it. Disabling it suspends the claim, and the runbook says so.
- **The migration blocks token inserts while it writes the older rows' records.** → Sign-in and Home wait for that transaction. Its length grows with the count of live credential rows. The rollout reads that count before the merge.
- **The migration job cannot reach the database, or the CI service is down.** → Builds fail after the wait and the previous deployment serves. The operator runs `scripts/migrate.ts` by hand with the credential from the operator's secret store, which also records the schema release.
- **The log grows faster than the estimate.** → The retention bounds it, and the prune can delete about ten times the estimated insert rate. The runbook gains a size check.
- **The log is a record of activity times.** → It holds opaque identifiers only, and the retention bounds it. The privacy page must name it. See Open Questions.
- **The gateway release rolls too early.** → A ticket signed before the web release is refused for the rest of its life. The owner asks for the download again. The task states the wait.
- **Each deploy waits for the migration job.** → A deploy takes longer by the job's run time. The job installs dependencies and connects once.
- **The schema owner's exemption hides a broken flow in ordinary tests.** → Most suites run as the role that owns the schema, so a guard never refuses them. Only the suites that connect as the web app's role prove the flows.

## Migration Plan

`tasks.md` holds each step with its evidence. The order matters:

1. Before the merge, the operator creates the protected environment and its secret, and creates the audit role. The operator confirms that the job's runner can reach the migration address, and reads the repository settings and the database facts that the lock depends on.
2. The operator approves the merge. The job applies the migration and the grants. The lock and the log are in force from that moment, and the web app starts to store ticket rows.
3. The operator reads the log and runs the flows once against production.
4. The operator removes the schema-owner credential from every web deployment environment, rotates it, and checks the preview and development variables.
5. The operator rolls the gateway release that requires ticket rows, at least one day after step 2.
6. The evidence goes to the owner of the privacy page text.

Rollback:

- **A flow fails under the lock.** The schema owner runs the emergency statement from the runbook. A commit then fixes the grants script or the guard.
- **A revert before step 4.** The revert restores the build-time migration, and its build applies the earlier grants script. The web app's role regains update and delete on every table, the new ones included. The guards still refuse a change to a fixed or one-way column and a delete of an identity row. They also refuse every write to the log and to `schema_releases`, and every update of a ticket row. The migration's tables and triggers stay.
- **A rebuild of an earlier commit between steps 2 and 4.** It applies the earlier grants script in the same way. The next run of the migration job restores the rights. Step 4 follows step 2 closely for that reason.
- **After step 4.** The earlier build script cannot migrate. With no schema-owner connection string, it falls back to the web app's connection string, which holds no right on `schema_migrations`, and the build fails. A revert of this change is then a fix forward through the migration job. A promotion of an existing deployment still works, because it runs no build.
- **The gateway.** Roll the gateway back to its previous image before the web app goes back past this change (D8).

## Open Questions

Each question has a default that this design already uses.

1. **Retention.** The design keeps a record until 90 days after its credential expires. A longer period keeps evidence for longer. It also keeps a finer record of when each account was active, and costs storage in proportion. Home's two-minute tokens are four fifths of the log, so their retention decides its size. The period becomes part of the public claim.
2. **The migration job's runner.** A hosted runner may not reach the migration address. The choice is then a runner inside the database's network, or opening the address to hosted runners. The first keeps the address closed. It adds a machine to maintain, and a runner group that only this workflow may use.
