Groups 1 to 6 and 9 to 11 are one implementation PR. Group 7 is the live rollout, and every
step in it is the operator's. The change ships three migrations, which take the
next free numbers: 0131 to 0133 at the time of writing. The first holds
`schema_releases` and the guards. The second holds the log, the ticket table,
the recording triggers and the records for existing rows (D5). The third holds
the record of image changes (D13). `design.md` names each decision by its
number.

## 1. Schema release pipeline (D9, D10)

- [x] 1.1 In the first migration, set a lock timeout of five seconds for the
  transaction, then take D5's locks in D5's order with one `LOCK TABLE`
  statement. Create `schema_releases` (commit, status, release time) with a
  guard that refuses every write unless the schema owner runs it. Revoke every
  right on it in the same transaction. In `scripts/exomem-cloud-grants.sql`,
  give the web app's role select on it and nothing else. Verify: as the web
  app's role, a select succeeds. An insert, update, delete and truncate are
  refused, also when the role holds those rights on the table.
- [x] 1.2 In `scripts/migrate.ts`, accept a commit and a list of superseded
  commits, each as a full 40-character hash. With a commit, record its schema
  release after the grants script succeeds, and record each listed commit as
  superseded. Record with an insert that leaves an existing row unchanged. A dry
  run takes no migration lock and creates no table, and an absent tracking
  table counts as an empty applied set. Verify on a disposable PostgreSQL: a
  successful run with a commit records the release. A failed migration, a
  failed grants script, a dry run and a run with no commit record none. A
  commit that already has a row keeps its status. A malformed commit fails
  before the runner connects. A dry run on an empty schema leaves it empty,
  while another session holds the migration lock.
- [x] 1.3 Add the migration workflow under `.github/workflows/`. It starts on a
  push to `main` and by hand, in the protected environment, with a dry-run
  input. It has a concurrency group that never cancels a running job, and a
  dry run stays outside that group. It checks out the tip of `main` whatever
  commit started the run. After the install, and just before the migrate
  step, it reads the tip again and applies nothing when `main` moved. It lists
  the tip's superseded ancestors from the checkout's history. Only the migrate step
  receives the secret. Dependencies install with `npm ci --ignore-scripts`.
  Every action is pinned to a commit. Add a test that reads the workflow
  files: only this workflow names the protected environment, and it starts on
  no other event, and with no path filter on the push. Verify: in a scratch
  clone, the tip check applies at the tip and stops once `main` has moved on.
  On a scratch remote, a run that an older commit started releases the newer
  tip and records the older commit as superseded. After an install without scripts, a dry run
  of `scripts/migrate.ts` succeeds. The test fails when a second workflow
  names the environment. The reviewer reads the three hardening properties in
  the diff.
- [x] 1.4 Replace `scripts/vercel-maybe-migrate.ts` with a script that reads
  the build's schema release, and point `vercel-build` at it. Keep the
  control-plane key check. Verify: the script continues on `released`, fails
  at once on `superseded`, and fails after its bounded wait when no row
  appears. It keeps waiting when the table is missing or the select is
  refused. It logs that a newer release exists when one does. It fails a
  production build that carries no commit. It does nothing outside production,
  and logs a skip under `SKIP_SCHEMA_RELEASE_WAIT`.

## 2. Identity lock (D2, D3, D4)

- [x] 2.1 In the first migration, add the guard function and the triggers of
  D2. Fixed and one-way columns get an `AFTER UPDATE` row trigger with a `WHEN`
  clause. Deletes get an `AFTER DELETE` row trigger and a `BEFORE TRUNCATE`
  trigger. Guard `exomem_cloud_cells` as well: an `AFTER UPDATE` row trigger on
  `cell_id` and `tenant_id`, and the delete and truncate triggers. Build the
  guard function by D2's rules and revoke its execute right from `PUBLIC`.
  Change no rule of the three guards that exist today. Verify:
  tasks 5.1 and 5.2.
- [x] 2.2 In `scripts/exomem-cloud-grants.sql`, add the lock's section after the
  schema-wide grant. It revokes update and delete on the D2 tables from the
  web app's role. It then grants the D2 rights, each guarded on its table and
  column existing. It revokes the trigger right on every table in the schema
  from `PUBLIC` and from every role that is not the table's owner. Update the
  script's header, which names the exceptions to the schema-wide grant.
  Verify: task 5.6.
- [x] 2.3 In `cloud-grants-postgres.integration.test.ts`, change the assertion
  that the web app's role holds every right on every non-Cloud table. It now
  names the tables this change takes out. Verify: the suite passes, and the
  assertion fails if the lock's section is removed from the grants script.
- [x] 2.4 Move each fixture step that changes a fixed column or deletes an
  identity row as the web app's role to the role that owns the schema. Change
  no assertion. Verify: every existing PostgreSQL suite passes with the guards
  in place.
- [x] 2.5 In the first migration, pin `search_path` on each function of D2's
  "The create right": the schema owner's trigger and `SECURITY DEFINER`
  functions in the schema, and each SQL or PL/pgSQL function in the schema
  that a constraint, a column default or an index calls; only functions that
  the schema owner owns and that belong to no extension. Read the set from the
  catalog. A function that already sets `search_path` keeps its schemas in
  their order; append `pg_temp` only when it is not already last. Give a
  function with no setting the general pin: `pg_catalog`, then every schema of
  `current_schemas(false)`, then `pg_temp`. Before the general pin, raise an
  error that names each schema of that path which the schema owner,
  the bootstrap superuser and `pg_database_owner` do not own, so the migration
  fails and the old schema keeps serving. Every function of this change pins
  its path at creation. Verify: task 5.6, a migration that fails on a schema
  of another owner and applies on the same database without it, and every
  existing PostgreSQL suite passes with the pins in place.

## 3. Issuance log (D5, D6, D12)

- [x] 3.1 In the second migration, set a lock timeout of five seconds for the
  transaction, then take D5's locks in D5's order with one `LOCK TABLE`
  statement. Create `exomem_cloud_issuance_log` with its kind constraint, its
  five indexes and its guard. The audit uses the credential lookup and the
  partial index for late-commit replay. Add the recording function and revoke its execute
  right from `PUBLIC`. Add one `AFTER INSERT` trigger on each of the five
  credential tables, and on the service credential and token family tables an
  update trigger on the revocation time and a delete trigger that end the
  record (D6). Revoke every
  right on the log in the same transaction. After the triggers exist, in the
  same transaction, write one backfilled record for each credential row whose
  record the prune would keep: its end is empty or at most 90 days old. Verify:
  tasks 5.3 and 5.4.
- [x] 3.2 Add the prune function with its batch of 10,000 records and its
  90-day constant. Revoke its execute right from `PUBLIC` and give it to the
  web app's role. Call it from the reconcile job beside the OAuth maintenance,
  and report the deleted count. Verify: a record inside its retention survives
  any number of calls, and a record past it is deleted. A live service
  credential's record is never deleted. A revoked credential's record, and a revoked
  or deleted token family's, takes the database clock's time, whatever
  revocation time the row names, and is deleted 90 days after. A live
  family's record keeps its expiry.
- [x] 3.3 In `scripts/exomem-cloud-grants.sql`, revoke every right on the log
  from the web app's, the gateway's and the controller's roles on every run.
  Revoke execute on the guard, recording and prune functions from `PUBLIC`,
  and grant execute on the prune function to the web app's role. When the
  audit role exists, grant it select on the log and on the columns that the
  D12 checks compare. Verify: task 5.6.
- [x] 3.4 In the second migration, add a trigger function that runs with its
  caller's rights and pins its search path. Attach it to `exomem_cloud_cells`
  with an `AFTER UPDATE` row trigger that fires when the desired state becomes
  `deleted`, and an `AFTER DELETE` row trigger on a row that is not yet
  deleted. It sets `revoked_at` to the database clock on the tenant's
  unrevoked service credentials and leaves the revoking principal empty (D6).
  Take the cells lock first in D5's `LOCK TABLE`. After the triggers exist,
  revoke once, at the migration's time, every unrevoked service credential of
  a tenant that has no cell other than deleted ones, before the backfill.
  Revoke the function's execute right from `PUBLIC` in the migration and in
  the grants script. Verify: task 5.4's migration test, and the trigger tests
  of the issuance log suite in both states of group 5. As the web app's role,
  setting a cell to `deleted` ends the tenant's credentials and their records
  at the database clock, and another tenant's stay live. A cell that only
  stops changes nothing, and a second update changes nothing. A deletion at a fixed transaction snapshot is refused. A delete of a
  live cell row by the schema owner ends them, and a delete of an old deleted
  row beside a live cell does not. The migration ends the live credential of a
  tenant that has only deleted cells and keeps that of a tenant with a live
  cell.

- [x] 3.5 In the second migration, add a `BEFORE INSERT` row trigger on
  `exomem_cloud_service_credentials`. Its function runs with its caller's
  rights and pins its search path. It reads the tenant's cell that is not
  deleted with `FOR SHARE`, and raises SQLSTATE `23503` with the constraint
  name `exomem_cloud_service_credentials_live_cell` when there is none. Revoke
  the function's execute right from `PUBLIC` in the migration and in the grants
  script. In the service credential request, answer that refusal as
  `SERVICE_CREDENTIAL_TENANT_INELIGIBLE`. Answer a deadlock (SQLSTATE 40P01)
  that the sweep's lock order can cause as 503 `SERVICE_CREDENTIAL_RETRY` with
  `Retry-After: 3`, and not as a bare 500. Verify, in both states of group 5,
  with a statement timeout on each connection: a credential for a tenant whose
  only cell is deleted is refused. A deletion that starts while the insert is
  open waits for the commit, and the credential then ends at the database
  clock with its record. An insert that waits for an open deletion is refused
  after the commit. The request's own test shows the 409 answer, and a unit
  test shows the 503 answer for a thrown 40P01. Without
  `FOR SHARE`, the two waiting tests fail.

## 4. Download ticket rows (D8)

- [x] 4.1 In the second migration, create `exomem_cloud_download_tickets` with
  its unique key, its expiry index, its update guard and its recording
  trigger. In the grants script, give the web app's role select, insert and
  delete, and the gateway's role select. The row names no grant: the recording
  trigger reads the grant, the tenant and the user through the token family.
  Verify: as the web app's role, an update of a ticket row is refused, also
  after a grant of update on the table.
- [x] 4.2 In the download handler, store the ticket's row before the redirect
  answer, with `ON CONFLICT DO NOTHING`. In the scheduled maintenance, delete
  a bounded batch of expired ticket rows. Verify: a download request leaves
  one row and one issuance record, a second ticket with the same token family,
  path and expiry adds neither, and a maintenance run removes an expired row.
- [x] 4.3 In the gateway, require the matching unexpired row inside the
  statement that resolves the ticket's login. Verify: task 5.7.

## 5. Proof on a disposable PostgreSQL, as the real roles

Each test connects as the role it names, with that role's own login. Each
attack asserts that the statement is refused and that the row is unchanged.

Two rights states recur. The narrow state is what the new grants script gives.
The wide state is select, insert, update, delete and truncate on every table in
the schema, the log included. An earlier grants script gives the wide state
without truncate. Neither state holds the trigger right.

- [x] 5.1 Attacks as the web app's role, in both states. Re-point a grant's
  tenant and user, by update and by a conflict action. Overwrite an access
  token's digest and a refresh token's digest. Extend an expiry. Change a
  reviewer reference. Clear a revocation time and a consumption time. Re-point
  a service credential's tenant and overwrite its digest. Change a tenant's
  owner and a client's identifier. Re-point a cell to another tenant and
  rename a cell. Delete and truncate grants, clients, tenants, users, cells,
  service credentials and reviewer credentials. Truncate a
  table that one of them references, with `CASCADE`. Create a trigger on a
  guarded table. Then create temporary tables that carry the names of the
  guarded tables, the log and the grant table, and run the list again.
- [x] 5.2 The guards alone, with help that only the schema owner can give.
  The schema owner adds a `BEFORE` trigger that changes a grant's tenant: an
  update by the web app's role that names only `updated_at` is refused. The
  schema owner disables the delete guard on reviewer credentials. In the wide
  state, the web app's role still cannot delete a reviewer credential that a
  grant names: the grant's guard refuses the foreign-key action. As the schema
  owner, each change of task 5.1 succeeds on a row that is no candidate's, and
  the three existing guards still refuse theirs. A foreign-key action succeeds
  when the web app's role deletes a transaction that a grant names, and a
  token family that has tokens. A statement that keeps a revocation time that
  is already set succeeds. `EXPLAIN ANALYZE` of the Home mint's grant upsert
  lists no trigger of this change.
- [x] 5.3 Every insert path writes its records, through the real functions. A
  code exchange writes three. A refresh rotation writes two. A Home sign-in
  writes one for a new token family, and each Home mint writes one. A service
  credential and a download ticket write one each. A rolled-back transaction
  leaves none. A deleted and re-inserted token row has two. With temporary
  tables that carry the names of the log and the grant table, a token insert
  still records in the real log.
- [x] 5.4 The log resists the web app's, the gateway's and the controller's
  roles, in both states of group 5. Insert, update, delete and truncate on the
  log are refused. Dropping or disabling a recording trigger, creating a
  trigger on the log, replacing the recording function and setting
  `session_replication_role` are refused. Each of those roles, and the audit
  role, creates a temporary table and a trigger on it that runs the recording
  function. The trigger is refused and the log gains no record. After the
  schema owner renames the log table, a token insert fails and leaves no row.
  A migration run over existing credential rows writes one backfilled record
  for each row whose record the prune would keep, and none for a token that
  expired more than 90 days before.
- [x] 5.5 Every legitimate flow runs as the web app's role, on the rights of the
  new grants script: authorization and consent, invite admission, code
  exchange, refresh rotation, token revocation by the client, by the owner and
  by the operator, account revocation, reviewer credential issue and reviewer
  lineage revocation, the owner's app context, the Home sign-in, mint and
  stale-grant retirement, the maintenance prune, client registration, refresh,
  enabling and retirement, tenant admission and re-admission, account deletion
  and scrub, email change, service credential issue and revoke, and a ticket
  download. The PR changes no existing statement of these flows. The same run
  therefore covers the release that serves during a deploy. The reviewer
  checks that against the diff.
- [x] 5.6 Rights are exact. After the grants script, the web app's rights on
  the D2 tables equal the D2 table. Every column of a column-locked table is
  either changeable or in a guard's list, never both and never neither. A
  second run changes nothing. The gateway's and the controller's rights on
  those tables do not change. A column added after the grants script ran is
  not updatable by the web app's role. The audit role holds select on the log
  and on the compared columns, and nothing else. No role but the owner holds
  the trigger right on any table in the schema, also after a hand-typed grant
  and a second run. The schema's functions that run with their owner's rights
  are exactly the eight that main already had (Context) and this change's
  recording function and prune function. `PUBLIC` holds execute on none of
  them, nor on the guard function. Of the
  roles granted execute on the prune function, only the web app's role is one.
  Each function in the set
  of task 2.5, read from the catalog, pins a `search_path` that starts with
  `pg_catalog` and ends with `pg_temp`, and names only schemas that the schema
  owner, the bootstrap superuser or `pg_database_owner` owns. A function that
  its own migration pinned keeps its schemas: `exomem_cloud_record_issuance`
  pins exactly `pg_catalog, pg_temp`, and the import guards of migration 0103
  keep `pg_catalog`, their schema and `pg_temp`.
- [x] 5.7 The gateway refuses a correctly signed ticket that has no row, and
  serves one that has its row. It refuses one whose path, token family or
  expiry differs from the stored row. A download request runs as many database
  statements as it did before this change. One new ticket retires one expired row
  and keeps both issuance records. Issuance succeeds without deleting a row
  when the bounded set of expired candidates is locked.
- [ ] 5.8 Cost proof (D7). For comparison with the earlier sample, generate data
  for 10,000 tenants and a log of 10 million records. With `pgbench`, run the Home mint transaction's
  statements with and without this change's triggers: five runs each, same
  machine, same data. Report the median and the 95th percentile of both arms,
  the write-ahead-log bytes for each mint, and the measured size of a record.
  Report `EXPLAIN (ANALYZE, BUFFERS)` of one prune call and of each D12 read.
  Pass: the median rises by less than one millisecond, the prune reads only
  what it deletes, and no D12 read of the log scans the whole log. The credential check
  reads a primary-key page from its source table before filtering by time. Keep the results as private evidence. The run at
  `e8a7c3db` used the predecessor indexes and audit queries. The current
  indexes change insert cost. Repeat the write proof with the same instrument
  and run the current D12 queries on the generated log. The 10-million-record
  run gives a sample result. Verify the budget at the projected load and
  retained volume, or show that the sample covers the same index working set
  and write conditions.
- [x] 5.9 Add the new suites to the PostgreSQL integration list in
  `.github/workflows/test.yml`. Verify: CI runs them.

## 6. Documentation

- [x] 6.1 `docs/runbooks/production-keys-and-storage.md`: replace the
  build-time migration section. Describe the migration job, the manual run
  with the operator's own copy of the credential and a named commit, and
  `SKIP_SCHEMA_RELEASE_WAIT`. Say that a migration that meets its lock timeout
  or a deadlock fails the job, and that the operator starts the job again and
  redeploys a production build that already failed. Remove `SKIP_VERCEL_MIGRATE`
  and the procedure that pulls production variables to a local file.
- [x] 6.2 `docs/runbooks/exomem-cloud-operations.md`: what the lock refuses,
  and each emergency statement with what it suspends. The issuance log: the
  D12 checks as the audit role, with the hour that each run reads again, a
  size check, and the statement that disables recording. The four catalog
  checks of D12: the trigger right, the web app's role memberships, the web
  app's rights beyond what the grants script gives it (with the steps that
  restore them), create rights held by a role other than a superuser, the
  schema owner or `pg_database_owner`, and schemas that another role owns.
  Ticket rows. The deploy order and the rollback order of D8.
- [x] 6.3 `docs/runbooks/vercel-deployments.md` and the README's migration
  section: the production build reads its schema release and never migrates.
  Say beside promotion, rollback and uploaded deployments that none of them
  checks the schema release.

## 7. Live rollout (operator steps)

Every step here changes or reads production. The operator runs it, or approves
that one step for an agent to run. No step runs because an earlier one was
approved. Evidence that holds a host name, an account identifier or a figure
read from production stays out of this repository: tick a step with its outcome
and its date.

- [ ] 7.1 Before the merge, create the protected environment, restrict it to
  `main`, and add the schema-owner connection string as its secret. Evidence:
  the environment's settings show the branch rule and list the secret by name.
- [ ] 7.2 Before the merge, confirm that the job's runner can reach the
  migration address. If it cannot, see Open Question 2 in `design.md`. Put a
  self-hosted runner in a runner group that only this workflow may use.
  Evidence: the firewall rule, or one successful connection from that runner
  class.
- [ ] 7.3 Before the merge, read three settings. D9 says what each one
  prevents. The ruleset on `main` names no bypass actor, so no unchecked
  commit reaches the job. Administrators cannot bypass the protected
  environment's rules, so the branch rule has no exception. No installed app
  holds the administration right on the repository, so none can edit the
  ruleset or the environment. Evidence: one line for each setting. Fix any
  failure before step 7.5.
- [ ] 7.4 Before the merge, read the database facts that the lock depends on.
  The schema owner owns every table in the schema and every function in it
  that belongs to no extension. No role other than a superuser, the schema
  owner or `pg_database_owner` holds a create right on the database or on a
  schema outside `pg_catalog` and `information_schema`, directly or through a
  membership; this covers the web app's, the gateway's, the controller's and
  the audit role. Every schema belongs to the schema owner, the bootstrap
  superuser or `pg_database_owner`, and the database's owner is the schema
  owner or the bootstrap superuser. A wrong firing stops the rollout at this
  step until the operator reads the listed right; nothing changes in
  production. The web app's
  role is a member of no role. It holds no superuser, role-creation or
  replication attribute, no create right on the database or on any schema,
  and no right to set `session_replication_role`. No role but the owner holds
  the trigger right on any table in the schema. Production runs the same
  PostgreSQL major version as CI, so the foreign-key test of D2 holds there.
  Read the count of rows that each of the second migration's backfill reads
  scans, which are the full source tables: this migration runs once, against
  today's data. That count sets how long the migration blocks writes to the
  cell, session, token and service credential tables, and the go/no-go uses it. The
  query also counts the rows that each backfill writes, by the backfill's own
  predicate: a row counts when the end that its record would take is empty or
  at most 90 days old.

  ```sql
  SELECT 'token_families' AS source, count(*) AS rows_read,
         count(*) FILTER (WHERE CASE WHEN family.revoked_at IS NOT NULL
                                     THEN least(family.expires_at, now()) ELSE family.expires_at END
                                >= now() - interval '2160 hours') AS rows_written
  FROM exomem_oauth_token_families AS family
  UNION ALL SELECT 'access_tokens', count(*),
         count(*) FILTER (WHERE expires_at >= now() - interval '2160 hours')
  FROM exomem_oauth_access_tokens
  UNION ALL SELECT 'refresh_tokens', count(*),
         count(*) FILTER (WHERE expires_at >= now() - interval '2160 hours')
  FROM exomem_oauth_refresh_tokens
  UNION ALL SELECT 'browser_sessions', count(*),
         count(*) FILTER (WHERE expires_at >= now() - interval '2160 hours')
  FROM exomem_sessions
  UNION ALL SELECT 'service_credentials', count(*), count(*)
  FROM exomem_cloud_service_credentials;
  ```

  Create the audit role as the schema owner or another role
  that holds the role-creation right: `CREATE ROLE substrate_audit LOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;`, then set its password
  with `\password substrate_audit` in `psql` and store it in the operator's
  secret store. The role needs the connect right on the database, which
  `PUBLIC` holds unless the operator revoked it. If the operator revoked it,
  run `GRANT CONNECT ON DATABASE <database> TO substrate_audit;`. The role
  needs no other right and no membership in any role. The grants script gives
  it the select on the log and on the columns that the D12 checks compare
  when the merge's job runs. The catalog checks read `pg_catalog`, which
  every role can read.

  Create the daily-check role with the runbook's statements ("The read-only
  role for daily checks"). It may also come later: the next run of the grants
  step gives it its columns. Evidence: the catalog queries' outcome. Fix any
  failure before step 7.5.
- [ ] 7.5 Pause operator service credential issuance until the new web release serves.
  Approve the merge of the implementation PR. The merge applies the
  migrations to production. The lock and the log are in force from that
  moment, and the web app starts to store ticket rows. From this step, hold
  every gateway roll for one day (task 7.9). If a migration meets
  its lock timeout or a deadlock, start the job again. If the production build
  already failed, redeploy it after the job is green. Evidence: the job is
  green, the merge commit has a schema release, and the production build read
  it and deployed.
- [ ] 7.6 Read the log and run the flows once. Sign in, connect an app, wait
  for one token refresh, open Home, download a file, disconnect the app, and
  see one maintenance run succeed. Run the D12 checks as the audit role, the
  check of the web app's rights included. Read the install
  time once, as the runbook says, and run both audit sweeps to their fixed
  targets. Evidence: the flows add records for
  the test account, and the checks list nothing. A row from the rights check
  means that an earlier grants script ran after the job, and step 7.7 takes
  the right back. Run no attack against production; task 5.1 is that proof.
- [ ] 7.7 On the day of step 7.5, remove the schema-owner connection string and
  `SKIP_VERCEL_MIGRATE` from every web deployment environment. Then rotate the
  schema-owner credential and store the new value in the protected
  environment. Until this step, a rebuild of an earlier commit applies the
  earlier grants script. So can the production build of the commit before this
  change, if it was still in flight at step 7.5: it waits on the job's lock,
  then applies that script after the job's own. When no build of an earlier
  commit is still running, run the `migrate-database` workflow for `main` with
  `dry_run` set to false. A dry run applies no grants. The job's grants script
  restores the narrow rights. Then run the runbook's check of the web app's
  rights as the audit role. Evidence: a listing of variable names shows no
  schema-owner variable, the non-dry run is green, the rights check lists no
  row, and a connection with the old credential is refused.
- [ ] 7.8 Read the host and the database name of each preview and development
  database variable, without printing a secret. Replace and rotate any that
  names the production database. Check that no web deployment environment
  holds the cell token key or the artifact signing key. Evidence: one line for
  each variable that says production or not production.
- [ ] 7.9 Hold every gateway roll until at least one day after step 7.5. Any
  gateway image built from `main` after the merge already requires ticket
  rows, so the hold covers a routine roll and an unrelated fix too. Then roll
  the gateway release that requires ticket rows. From then on, roll the
  gateway back before the web app goes back past this change. Evidence: no
  gateway roll between step 7.5 and this step, and a download succeeds
  through the new gateway.
- [ ] 7.10 Send the evidence of steps 7.5 to 7.9, with the list "What the claim
  does not cover", to the owner of the privacy page text. This change edits no
  public claim.

## 8. Archive order (D8)

- [ ] 8.1 Archive this change only after `add-cloud-media-access` is archived.
  That change defines the download ticket, and this one adds a requirement
  beside its definition. Verify: the canonical gateway spec defines the
  download ticket before this change's requirement joins it.

## 9. Record of image changes (D13)

- [x] 9.1 In the third migration, create `exomem_cloud_image_changes` with the
  owner guards, revoke every right that a default privilege gave on it, and add
  the recording function and its triggers on the cells, settings and rollout
  tables. In the grants script, revoke the table, its sequence and the function
  from the service roles, and give the audit role select. Verify, in both
  rights states: each change of each of the four images writes one line with
  the old image, the new image and the role that connected. An update that
  changes no image writes none. A rolled-back change leaves none. A renamed
  settings key writes one. Every write on the record by the web app's, the
  controller's and the gateway's roles is refused. A temporary table with the
  record's name takes no line. When the record cannot be written, the image
  change fails with an error that names it, and a plain status update passes.

## 10. Browser sessions in the lock and the log (D1, D2, D5)

- [x] 10.1 Add `exomem_sessions` to the locks of the first and the second
  migration, its identity guard to the first, and the kind `browser_session`,
  its recording trigger and the records for existing sessions to the second.
  Narrow the web app's role to the columns that its flows change, and give the
  audit role the identifier and the creation time. Verify, in both rights
  states: a changed person, digest or expiry and a cleared revocation time are
  refused. An insert by the web app's role writes one record with the person,
  the tenant and the expiry. A factor check, a missed try, a revocation and a
  delete pass and leave the record. Every sign-in, recovery, reset, reviewer
  and deletion suite stays green.

## 11. Read-only role for daily checks (D14)

- [x] 11.1 In the grants script, take back every right of `substrate_observer`
  in the schema and grant select on the columns that D14 lists, when the role
  exists. Verify: the role reads exactly the listed columns, whatever the
  source of the right. It holds no write right on a table, column or sequence,
  no create right and no owner-rights function. The daily checks run as the
  role. A whole cell row, a wrapped key, a recipient, a payload and a digest
  are refused, and so is every write. A hand-typed grant is gone after a second
  run. The script passes for a role that does not exist.
- [x] 11.2 Write the runbook section: how the operator creates the role and
  sets its password, and what the role can read.
