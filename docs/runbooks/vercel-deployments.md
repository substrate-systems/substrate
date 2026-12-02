# Vercel deployment policy

Git pushes deploy `main` automatically. Every other branch is opted out through
`git.deploymentEnabled` in `vercel.json`, including slash-containing task branches.
This prevents routine agent branches from creating unused preview builds.

Run tests and production builds locally with disposable test state. When a real
preview is needed, deploy the reviewed branch explicitly with the Vercel CLI
from a checkout linked to this project. Do not use `--prod` for a preview. Record
its purpose and remove that exact preview when its acceptance work is finished.

An old branch needs the current `vercel.json` before its next push; this policy
does not retroactively change its committed configuration. It also does not
delete existing deployments or reduce retained storage by itself. Inventory
old deployments separately, preserve production/current aliases and rollback
targets, and remove only confirmed unused previews.

## Production builds and the schema release

A production build never migrates the database. The protected job `migrate` applies the migrations and the grants script for the tip of `main`, then records a schema release for that commit. The build script `scripts/wait-for-schema-release.ts` reads the row for the build's commit and continues only on `released`. `production-keys-and-storage.md` describes the job, the wait and the manual run.

The check runs in every production build that the platform makes from source: a push, a redeploy and a deploy hook. It does not run in these cases, because none of them runs the build script:

- **Promotion** of an existing deployment to production.
- **Instant rollback** to an earlier deployment.
- **A deployment that was built elsewhere and uploaded** with the Vercel CLI.

Each of the three serves code without a check of the schema. The schema may be older or newer than that code. Each migration stays compatible with the release before it, so a rollback of one release is safe. Before you promote, roll back further, or upload a deployment, follow these steps:

1. Read the commit of the deployment that you plan to serve.
2. As the schema owner, run `SELECT commit_sha, status FROM schema_releases WHERE commit_sha = '<hash>'`. A `released` row means the schema is at least as new as that commit.
3. If the row is missing or `superseded`, read the commits between that one and the newest `released` row. Serve the deployment only when none of them adds a migration that breaks the older code.

The expected result is a decision that you can name: the schema fits the code, or you start the migration job first.

To ship one production build while the job cannot run, set `SKIP_SCHEMA_RELEASE_WAIT=1` in the Production environment, and unset it afterwards.

Reference: [Vercel Git configuration](https://vercel.com/docs/project-configuration/git-configuration).
