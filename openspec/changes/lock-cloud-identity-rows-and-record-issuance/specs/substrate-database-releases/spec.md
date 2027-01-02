## ADDED Requirements

### Requirement: Production migrations run from a protected job outside the web deployment

Production migrations and the grants script SHALL run from a continuous-integration job in a protected environment that accepts only the default branch. That environment SHALL be the only automated holder of the schema-owner credential. The job SHALL apply only the tip of the default branch, one run at a time, whatever commit started the run. It SHALL record a schema release for that tip only after the migrations and the grants script succeed.

#### Scenario: A commit lands on the default branch

- **WHEN** a commit lands on the default branch
- **THEN** the job applies the pending migrations, then the grants script, then records a schema release for that commit

#### Scenario: A branch other than the default branch asks for the credential

- **WHEN** a workflow run for another branch names the protected environment
- **THEN** the run does not receive the schema-owner credential

#### Scenario: A migration fails

- **WHEN** a migration or the grants script fails
- **THEN** the job fails and records no schema release for that commit

#### Scenario: A run starts for a commit that is no longer the tip

- **WHEN** a run starts, or someone restarts one, and its commit is no longer the tip of the default branch
- **THEN** the job applies the tip of the default branch as it stands when the run starts, and records that tip as released
- **AND** it records the tip's first-parent ancestors, up to 100, that have no row as superseded

#### Scenario: A restarted run replaces the waiting run of a newer push

- **WHEN** someone restarts the run of an older commit while the run of a newer push waits, and the restarted run replaces the waiting one
- **THEN** the restarted run releases the newer tip, and no push stays without a release

#### Scenario: The default branch moves while the job installs

- **WHEN** a push lands after the job started and before it applies
- **THEN** the job reads the tip once more just before it applies, finds that it moved, and applies nothing
- **AND** the run that the push started applies the new tip

#### Scenario: A recorded commit never changes

- **WHEN** any run records a commit that already has a row
- **THEN** the row keeps its status

#### Scenario: Two commits land close together

- **WHEN** a second commit lands while the job runs for the first
- **THEN** the runs do not overlap, and the later commit's run applies last
- **AND** that run records as superseded the tip's first-parent ancestors, up to 100, that have no row

#### Scenario: The operator runs the job by hand

- **WHEN** the operator starts the job for the default branch as a dry run
- **THEN** the job lists the pending migrations of the tip and changes nothing, and it takes no migration lock and creates no table, so an empty database stays empty
- **AND** it neither cancels nor replaces a run that applies migrations

#### Scenario: A migration cannot take its lock

- **WHEN** a migration waits longer than its lock timeout for a table lock
- **THEN** the migration fails, the job fails, and no schema release is recorded

#### Scenario: The migration runner is given no commit

- **WHEN** the migration runner runs locally or in a test job, with no commit named
- **THEN** it applies the migrations and the grants script and records no schema release

#### Scenario: The migration runner is given a malformed commit

- **WHEN** the caller names a commit that is not a full 40-character hash
- **THEN** the migration runner fails before it connects

### Requirement: A production build serves only after its commit's schema release

A production build of the web app SHALL run no migration. It SHALL finish only after the schema release for its own commit exists. It SHALL read that release with the web app's database role, and SHALL fail after a bounded wait. Migrations and the grants script SHALL stay compatible with the release that serves while the build runs.

#### Scenario: The schema release exists

- **WHEN** a production build starts and the schema release for its commit exists or appears inside the wait
- **THEN** the build continues

#### Scenario: The schema release never appears

- **WHEN** no schema release for the build's commit appears inside the wait
- **THEN** the build fails and the previous deployment keeps serving

#### Scenario: The release table is not readable yet

- **WHEN** the release table does not exist yet, or the web app's role may not read it yet
- **THEN** the build treats that as no schema release yet and keeps waiting

#### Scenario: The build's commit is superseded

- **WHEN** the build's commit is recorded as superseded
- **THEN** the build fails at once, without the wait
- **AND** its log says that a newer commit carries the schema release

#### Scenario: An older released commit is built again

- **WHEN** a production build runs for a commit whose schema release is older than the newest one
- **THEN** the build continues
- **AND** its log says that a newer schema release exists

#### Scenario: The serving release meets the new schema

- **WHEN** the job has applied a commit's migrations and grants, and that commit's build has not finished
- **THEN** existing user flows keep working under the new schema and grants
- **AND** during the migration that adds the service credential guard, the operator waits for the new web release before issuing service credentials

#### Scenario: A preview or development build

- **WHEN** a build runs outside the production environment
- **THEN** it neither migrates nor waits for a schema release

#### Scenario: The operator overrides the check

- **WHEN** the operator sets the documented override for one production build
- **THEN** that build does not wait, and its log says that it skipped the check

#### Scenario: A deployment that runs no build

- **WHEN** the operator promotes an existing deployment, rolls back to one, or uploads a deployment that was built elsewhere
- **THEN** no build script runs and nothing checks the schema release
- **AND** the runbook says so beside each of those procedures

#### Scenario: No web deployment environment writes a schema release

- **WHEN** the web app's role inserts, updates or deletes a schema release, whatever select, insert, update, delete and truncate rights it holds on the table
- **THEN** the database refuses the statement

### Requirement: No web deployment environment holds the schema-owner credential

No environment of the web deployment SHALL hold the schema-owner credential. Preview and development environments SHALL hold no credential for the production database. The operator SHALL rotate the schema-owner credential after it leaves the web deployment, so that an earlier copy stops working.

#### Scenario: The production environment is listed

- **WHEN** the operator lists the variables of every web deployment environment
- **THEN** no variable holds a schema-owner connection string

#### Scenario: A preview environment's database variables are read

- **WHEN** the operator reads the host and database name of each preview and development database variable
- **THEN** none names the production database

#### Scenario: An earlier copy of the credential is used

- **WHEN** a connection presents the schema-owner credential that the web deployment used to hold
- **THEN** the database refuses the connection

### Requirement: The migration job keeps the schema-owner credential to one step

The migration job SHALL expose the schema-owner credential to the step that runs the migration runner, and to no other step. It SHALL install dependencies without running package install scripts. It SHALL pin every action to a commit. A self-hosted runner for the job SHALL belong to a runner group that only this workflow may use. No other workflow SHALL name the protected environment.

#### Scenario: Another step reads its environment

- **WHEN** a step other than the migrate step runs
- **THEN** its environment holds no schema-owner credential

#### Scenario: A dependency declares an install script

- **WHEN** the job installs dependencies
- **THEN** no package's install script runs

#### Scenario: An action is referenced

- **WHEN** the workflow names an action
- **THEN** it names a full commit hash, not a tag or a branch

#### Scenario: Another workflow names the environment

- **WHEN** a workflow other than the migration workflow names the protected environment
- **THEN** a test in the repository fails
- **AND** it also fails when the migration workflow starts on any event other than a push to the default branch or a manual start

#### Scenario: The operator reads the settings outside the repository

- **WHEN** the operator reads the default branch's ruleset, the protected environment and the installed apps' permissions
- **THEN** the ruleset names no bypass actor
- **AND** administrators cannot bypass the environment's rules
- **AND** no installed app holds the administration right on the repository
