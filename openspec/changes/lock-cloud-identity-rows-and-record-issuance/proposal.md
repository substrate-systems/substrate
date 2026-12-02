## Why

Substrate's web app signs users in and issues the credentials that the Exomem Cloud gateway admits. The grants script (`scripts/exomem-cloud-grants.sql`) gives its database role update and delete rights on every table in the schema, OAuth rows included. With them it can re-point a grant to another tenant or overwrite a token's digest with no insert. Nothing records an issuance. The build script (`vercel-build` in `package.json`) runs migrations with the schema-owner connection string, so the build's environment must hold that credential, and a compromised build could also remove any database control. So the privacy page can claim nothing about the account service. This change makes one claim true. The database records every credential that the gateway admits from the account service, in a log that the account service cannot alter. Those credentials are OAuth access and refresh tokens, token families, service credentials and download tickets. Export, import and deletion grants are outside the log. The account service also cannot change a credential row's identity or revive a revoked credential. Replacing a credential takes an insert, which the log records.

## What Changes

- **Schema releases leave the web build.** A continuous-integration job in a protected environment applies migrations and the grants script for the tip of `main`. It then records a schema release for that commit, and records each overtaken commit as superseded. The production build runs no migration. It waits for its commit's schema release and fails at once when its commit is superseded. The schema-owner credential leaves every web deployment environment, and the operator rotates it. **BREAKING** for the operator: `SKIP_VERCEL_MIGRATE` and the migration procedure that pulls production variables from the web deployment go away.
- **Identity lock.** Guard triggers refuse every change to an identity field of a grant, token family, access token, refresh token, client or service credential. They also refuse a change to a tenant's owner and to a cell's identifier or tenant. A revocation time and a consumption time change only from empty to a time. Guards refuse a delete of a grant, client, tenant, user, cell, service credential or reviewer credential. Each guard holds for every role except the schema owner, whatever select, insert, update, delete and truncate rights that role holds. A guard checks the stored row, so no trigger that runs before it can slip a change past. On the five column-locked tables that the grants script narrows (grants, token families, access tokens, refresh tokens and service credentials), the web app's database role also keeps update rights only on the columns its flows change.
- **The trigger right stays with the schema owner.** A role that holds the trigger right on a table can run its own code as the schema owner, and no guard holds against that. The grants script therefore revokes that right on every table in the schema from every other role, on every run. `PUBLIC` holds no execute right on the functions that this change adds. Every function that the database can run as the schema owner for another role pins its search path, so a role's own operator cannot run in place of the built-in one.
- **No switch.** The lock and the log are in force once the migrations apply. Relaxing either one takes a migration or a grants change, which is a reviewed commit.
- **Issuance log.** An owner-owned trigger writes one record for every access token, refresh token, token family, service credential and download ticket row, in the inserting transaction. The log refuses every write that the schema owner does not run. A read-only audit role reads it in bounded ranges. A record is kept until 90 days after its credential expires or, for a service credential, which has no expiry, until 90 days after it is revoked or its row is deleted. A token family's record can therefore last up to its 365-day expiry plus 90 days. Records also outlive account deletion for that window, because no flow but the schema owner deletes a record.
- **Download tickets get a stored row.** A download ticket is a credential that the web app signs with a key it holds. Today no row backs it. The web app now stores one row for each ticket, and the gateway refuses a ticket without its row.
- **Proof as the real roles.** Tests on a disposable PostgreSQL run every legitimate flow as the web app's role. They run each attack as that role twice: with the new rights, and with select, insert, update, delete and truncate on every table.

The account service stays the sign-in provider, so it can still issue a credential for any account. This change records that issuance. It does not prevent it. `design.md` lists exactly what the claim does not cover.

## Capabilities

### New Capabilities

- `substrate-database-releases`: how the production schema is released, when a production build may serve, and which environment may hold which database credential.

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: OAuth identity fields are unchangeable once written, and the web app's role holds only the rights its flows need. Only the schema owner can attach a trigger. Every issued credential is recorded in a log that only the schema owner can write.
- `exomem-cloud-service-credentials`: a service credential row is unchangeable, and its creation is recorded.
- `exomem-hosted-gateway`: the gateway admits a download ticket only with its stored row.

## Impact

- **Database:** two migrations. The first adds the schema release table and the guards, and pins the search path of the functions that run as the schema owner. The second adds the issuance log, the recording triggers and the download ticket table. It blocks writes to the token and service credential tables while it records existing rows. Each sets a lock timeout. `scripts/exomem-cloud-grants.sql` gains the lock's rights, the trigger and execute revokes, and the audit role's rights. No new grants file.
- **Deployment:** a new workflow under `.github/workflows/`, `scripts/migrate.ts`, the `vercel-build` script and the script it calls. Each deploy waits for the migration job before it builds.
- **Web app:** the download handler stores a ticket row, and the reconcile job prunes ticket rows and issuance records. No other flow changes its SQL.
- **Gateway:** one release that requires the ticket row. It rolls at least one maximum ticket lifetime after the web release, and it rolls back before the web app does.
- **Other changes:** the gateway requirement stands beside the download-ticket requirements of the active change `add-cloud-media-access`. Archive that change first; `tasks.md` holds the step.
- **Tests:** `cloud-grants-postgres.integration.test.ts` changes its assertion that the web app's role holds every right on every non-Cloud table. A fixture step that the lock refuses moves to the role that owns the schema.
- **Runbooks:** `docs/runbooks/production-keys-and-storage.md`, `docs/runbooks/exomem-cloud-operations.md`, `docs/runbooks/vercel-deployments.md` and the README's migration section.
- **Operator steps:** the protected environment and its secret, the audit role, the settings and database checks, and the merge that applies the lock and the log. Then removing and rotating the schema-owner credential, and rolling the gateway. `tasks.md` lists each one.
- **Storage and privacy:** the issuance log is a new retained record, and each backup grows by its size. It shows when each account's apps and Home were active, by opaque identifier, for the retention period above. The privacy page must say so when it states the claim.
