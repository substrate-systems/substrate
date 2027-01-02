import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createHmac } from "node:crypto";
import { jwtVerify } from "jose";
import { Pool, type PoolClient } from "pg";
import { POST as postCloudRestore } from "@/app/api/exomem/admin/cloud-restores/route";
import { applyMigrations } from "../../../../scripts/migrate";
import { randomCloudCellId, redeemCloudInviteAtomic } from "../cloud-admission";
import { handleCloudExportLinkRequest, handleCloudExportsRequest } from "../cloud-exports";
import {
  handleCloudRestorePermissionRequest,
  RESTORE_EXECUTOR_SIGNATURE_HEADER,
} from "../cloud-restore-permission";
import { handleCloudHomeLevelsRequest } from "../cloud-home-mcp";
import { reconcileCloudCellDesiredState } from "../cloud-lifecycle";
import { applyCloudReleaseChanges, getCloudRolloutView } from "../cloud-release";
import { findCloudOAuthAccessToken, findCloudOAuthLogin, recordCloudAppUse } from "../cloud-oauth";
import { findCloudServiceCredential } from "../cloud-service-credentials";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { digestSecret, generateExternalToken } from "../security";
import { loadOpenServiceNotices } from "../service-notice-header";
import { assertCellAcceptsGrant } from "./cell-grant-rules";
import { seedWorld } from "./identity-lock-fixture";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { TEST_ROLE_PASSWORD } from "./test-role-password";

// D7 (reopened task 3.2): scripts/exomem-cloud-grants.sql is the single
// implementation of both (1) schema-wide substrate_app DML plus default
// privileges for later migrations, and (2) the C1 privilege table -- exactly
// on C1-C1d, which the script revokes substrate_app's schema-wide grant on
// before applying. This suite proves it against real roles and a real
// database, not a superuser connection that cannot see a missing grant:
// substrate_owner owns the schema and runs the migrations (as production
// does through DATABASE_MIGRATION_URL); substrate_app, exomem_cellctl and
// exomem_gateway are plain login roles with no other privilege.

// The export link's per-account rate limit keys its bucket with this key.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const TEST_PASSWORD = TEST_ROLE_PASSWORD;
const CLOUD_ROLES = ["substrate_app", "exomem_cellctl", "exomem_gateway"] as const;
const WRITER_EXECUTOR_ROLE = "exomem_executor";
const C1_TABLES = [
  "exomem_cloud_cells",
  "exomem_cloud_settings",
  "exomem_cloud_capacity",
  "exomem_cloud_rollout",
] as const;
// Migration 0083 fixes these evidence and authentication tables, not tenant vocabulary.
const ACCESS_RECORD_TABLES = [
  "exomem_cloud_access_receipts",
  "exomem_cloud_access_records",
  "exomem_cloud_access_entries",
  "exomem_cloud_placements",
] as const;
const ACCESS_AUTH_TABLES = [
  "exomem_cloud_access_grants",
  "exomem_cloud_access_sessions",
  "exomem_cloud_access_challenges",
] as const;
const CLOUD_RESOURCE = "https://cloud.example.test/mcp/v1";
// The identity lock takes rights from these tables; each entry is what substrate_app holds on
// the table itself. A column grant is not a table right, so a column-locked table shows no update.
const NO_RIGHTS = { select: false, insert: false, update: false, delete: false };
const LOCKED_TABLE_RIGHTS = {
  exomem_oauth_grants: { select: true, insert: true, update: false, delete: false },
  exomem_oauth_token_families: { select: true, insert: true, update: false, delete: true },
  exomem_oauth_access_tokens: { select: true, insert: true, update: false, delete: true },
  exomem_oauth_refresh_tokens: { select: true, insert: true, update: false, delete: true },
  exomem_cloud_service_credentials: { select: true, insert: true, update: false, delete: false },
  exomem_sessions: { select: true, insert: true, update: false, delete: true },
  exomem_oauth_clients: { select: true, insert: true, update: false, delete: false },
  exomem_tenants: { select: true, insert: true, update: false, delete: false },
  exomem_users: { select: true, insert: true, update: true, delete: false },
  exomem_marketplace_reviewer_credentials: { select: true, insert: true, update: true, delete: false },
  schema_releases: { ...NO_RIGHTS, select: true },
  exomem_cloud_issuance_log: NO_RIGHTS,
  exomem_cloud_download_tickets: { select: true, insert: true, update: false, delete: true },
} as const;

let adminPool: Pool | undefined;
let ownerPool: Pool | undefined;
let appPool: Pool | undefined;
let cellctlPool: Pool | undefined;
let gatewayPool: Pool | undefined;
let executorPool: Pool | undefined;
let observerPool: Pool | undefined;
let schema: string | undefined;

function cellId(fill: string): string {
  return fill.repeat(16).slice(0, 16);
}

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    let text = strings[0];
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await client.query(text, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount ?? 0 };
  };
}

function roleUrl(base: string, role: string): string {
  const url = new URL(base);
  url.username = role;
  url.password = TEST_PASSWORD;
  url.searchParams.set("options", `-c search_path=${schema},public`);
  return url.toString();
}

async function ensureRole(name: string): Promise<void> {
  await adminPool!.query(
    `DO $$
     BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') THEN
         CREATE ROLE ${name} LOGIN PASSWORD '${TEST_PASSWORD}';
       ELSE
         ALTER ROLE ${name} WITH LOGIN PASSWORD '${TEST_PASSWORD}';
       END IF;
     END
     $$;`
  );
}

/** `has_table_privilege`/`has_sequence_privilege` resolve unqualified names
 * through the CALLING connection's own search_path, so every catalog query
 * below runs on `ownerPool`, which already carries `-c search_path=<schema>,public`. */
async function tablePrivileges(
  role: string,
  tableNames: readonly string[]
): Promise<Record<string, { select: boolean; insert: boolean; update: boolean; delete: boolean }>> {
  const result: Record<
    string,
    { select: boolean; insert: boolean; update: boolean; delete: boolean }
  > = {};
  for (const name of tableNames) {
    const { rows } = await ownerPool!.query<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
    }>(
      `SELECT has_table_privilege($1, quote_ident($2), 'SELECT') AS can_select,
              has_table_privilege($1, quote_ident($2), 'INSERT') AS can_insert,
              has_table_privilege($1, quote_ident($2), 'UPDATE') AS can_update,
              has_table_privilege($1, quote_ident($2), 'DELETE') AS can_delete`,
      [role, name]
    );
    result[name] = {
      select: rows[0]!.can_select,
      insert: rows[0]!.can_insert,
      update: rows[0]!.can_update,
      delete: rows[0]!.can_delete,
    };
  }
  return result;
}

async function publicTableNames(): Promise<string[]> {
  const { rows } = await ownerPool!.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
     ORDER BY table_name`
  );
  return rows.map((row) => row.table_name);
}

/** Compare every relation/column grant by meaning, including grant options.
 * PostgreSQL can reorder equivalent ACL entries when grants are reapplied. */
async function aclSnapshot(): Promise<{ relacl: unknown[]; attacl: unknown[] }> {
  const relacl = await adminPool!.query(
    `SELECT c.relname, acl.grantor, acl.grantee, acl.privilege_type, acl.is_grantable
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN LATERAL aclexplode(COALESCE(c.relacl,
       acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner)
     )) acl ON true
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'S')
     ORDER BY c.relname, acl.grantor, acl.grantee, acl.privilege_type, acl.is_grantable`,
    [schema]
  );
  const attacl = await adminPool!.query(
    `SELECT c.relname, a.attname, acl.grantor, acl.grantee, acl.privilege_type, acl.is_grantable
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL aclexplode(a.attacl) acl
     WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attname, acl.grantor, acl.grantee, acl.privilege_type, acl.is_grantable`,
    [schema]
  );
  return { relacl: relacl.rows, attacl: attacl.rows };
}

const bindingByCell = new Map<string, string>();

/** A writer fence names a binding of its own cell, so a fixture that opens one records its cell's binding first. */
async function bindingOf(cell: string): Promise<string> {
  const known = bindingByCell.get(cell);
  if (known) return known;
  const id = randomUUID();
  await ownerPool!.query(
    `INSERT INTO exomem_cloud_storage_bindings
       (storage_binding_id, cell_id, provider, csi_volume_handle, namespace_uid, claim_uid, volume_uid)
     VALUES ($1, $2, 'hetzner', $3, $4, $5, $6)`,
    [id, cell, randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  );
  bindingByCell.set(cell, id);
  return id;
}

async function newTenant(reviewerPurpose = false): Promise<string> {
  const email = `cloud-grants-${randomUUID()}@example.test`;
  const user = await ownerPool!.query<{ id: string }>(
    "INSERT INTO exomem_users (email) VALUES ($1) RETURNING id",
    [email]
  );
  const tenant = await ownerPool!.query<{ id: string }>(
    "INSERT INTO exomem_tenants (owner_user_id, marketplace_reviewer_purpose) VALUES ($1, $2) RETURNING id",
    [user.rows[0]!.id, reviewerPurpose]
  );
  return tenant.rows[0]!.id;
}

/** A protected export with its live cell and that cell's current storage binding, as the owner role records them. */
async function newProtectedExport(): Promise<{ cell: string; exportId: string; binding: string }> {
  const cell = randomCloudCellId();
  await ownerPool!.query(
    "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
    [cell, await newTenant()]
  );
  const exportId = randomUUID();
  await ownerPool!.query(
    "INSERT INTO exomem_cloud_exports (export_id, cell_id, operation_grant, recipient) VALUES ($1, $2, 'signed-by-substrate', 'age1recipient')",
    [exportId, cell]
  );
  return { cell, exportId, binding: await bindingOf(cell) };
}

/** The executor opens the attempt, as it does at the pause Pod's first call. */
function openExportAttempt(
  fixture: { cell: string; exportId: string; binding: string },
  window = "1 hour",
  pausePodUid: string | null = randomUUID()
) {
  return executorPool!.query(
    `INSERT INTO exomem_cloud_export_attempts (export_id, cell_id, source_binding_id, authority_until, pause_pod_uid)
     VALUES ($1, $2, $3, now() + $4::interval, $5)`,
    [fixture.exportId, fixture.cell, fixture.binding, window, pausePodUid]
  );
}

/**
 * The executor records capture, staging identity, upload, seal and the completed version: everything
 * short of publication. `omit` leaves a column out, to build the attempt that skipped a phase.
 */
async function completeExportAttempt(exportId: string, omit: string[] = []): Promise<void> {
  const phase: Record<string, unknown> = {
    staging_namespace_uid: randomUUID(),
    staging_claim_uid: randomUUID(),
    staging_volume_uid: randomUUID(),
    staging_provider: "hetzner",
    staging_csi_volume_handle: "staging-volume",
    captured_at: new Date(),
    upload_pod_uid: randomUUID(),
    upload_id: "upload-1",
    pack_pod_uid: randomUUID(),
    sealed_bytes: 12582912,
    sealed_sha256: "c".repeat(64),
    sealed_parts: 3,
    version_id: "version-1",
    completed_at: new Date(),
  };
  const written = Object.entries(phase).filter(([column]) => !omit.includes(column));
  await executorPool!.query(
    `UPDATE exomem_cloud_export_attempts
     SET ${written.map(([column], index) => `${column} = $${index + 2}`).join(", ")}
     WHERE export_id = $1`,
    [exportId, ...written.map(([, value]) => value)]
  );
}

// Both times come from now(), so a lifetime of exactly seven days sits on the constraint's boundary.
function publishExportAttempt(exportId: string, linkLifetime = "24 hours") {
  return executorPool!.query(
    `UPDATE exomem_cloud_export_attempts
     SET verified_at = now(), link_url = 'https://objects.example.test/exports?versionId=version-1',
         link_expires_at = now() + $2::interval
     WHERE export_id = $1`,
    [exportId, linkLifetime]
  );
}

describe("Exomem Cloud grants PostgreSQL integration", { skip: !databaseUrl }, () => {
  before(async () => {
    schema = `cloud_grants_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    adminPool = new Pool({ connectionString: databaseUrl });

    // substrate_owner must exist and own the schema before any migration
    // runs -- it is the schema-creating, migration-running role in
    // production (DATABASE_MIGRATION_URL), not a superuser standing in for
    // it.
    await ensureRole("substrate_owner");
    await adminPool.query(`CREATE SCHEMA "${schema}" AUTHORIZATION substrate_owner`);
    const ownerUrl = roleUrl(databaseUrl!, "substrate_owner");

    // First run: substrate_app/exomem_cellctl/exomem_gateway do not exist
    // yet -- applyGrants's every role-existence guard is false, so this
    // creates and owns the pre-0079 schema with no grants applied,
    // exactly the state a fresh install reaches before those roles are
    // provisioned.
    const migrationRoot = await mkdtemp(join(tmpdir(), "cloud-grants-upgrade-"));
    try {
      for (const name of await readdir("migrations")) {
        if (name.endsWith(".sql") && name < "0079")
          await cp(join("migrations", name), join(migrationRoot, name));
      }
      await applyMigrations({ databaseUrl: ownerUrl, migrationsDir: migrationRoot });
      const roles = [...CLOUD_ROLES, WRITER_EXECUTOR_ROLE];
      for (const role of roles) await ensureRole(role);
      // The audit role reads the issuance log; the grants script gives it its reads only when it exists.
      await ensureRole("substrate_audit");
      await ensureRole("substrate_observer");
      await adminPool.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${roles.join(", ")}, substrate_observer`);
      // Grants must also work before any of migration 0079's columns exist.
      await applyMigrations({ databaseUrl: ownerUrl, migrationsDir: migrationRoot });
    } finally {
      await rm(migrationRoot, { recursive: true, force: true });
    }
    await applyMigrations({ databaseUrl: ownerUrl });

    ownerPool = new Pool({ connectionString: ownerUrl });
    appPool = new Pool({ connectionString: roleUrl(databaseUrl!, "substrate_app") });
    cellctlPool = new Pool({ connectionString: roleUrl(databaseUrl!, "exomem_cellctl") });
    gatewayPool = new Pool({ connectionString: roleUrl(databaseUrl!, "exomem_gateway") });
    executorPool = new Pool({ connectionString: roleUrl(databaseUrl!, "exomem_executor") });
    observerPool = new Pool({ connectionString: roleUrl(databaseUrl!, "substrate_observer") });
  });

  after(async () => {
    await appPool?.end();
    await cellctlPool?.end();
    await gatewayPool?.end();
    await executorPool?.end();
    await observerPool?.end();
    await ownerPool?.end();
    if (schema) await adminPool!.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool?.end();
  });

  it("gives substrate_app SELECT/INSERT/UPDATE/DELETE outside restricted Cloud tables, proven with a real round trip", async () => {
    const tableNames = await publicTableNames();
    const nonCloudTables = tableNames.filter(
      (name) =>
        !(C1_TABLES as readonly string[]).includes(name) &&
        !(ACCESS_RECORD_TABLES as readonly string[]).includes(name) &&
        name !== "schema_migrations" &&
        name !== "exomem_cloud_image_history" &&
        name !== "exomem_cloud_image_changes" &&
        name !== "exomem_cloud_restore_requests" &&
        name !== "exomem_cloud_writer_fences" &&
        name !== "exomem_cloud_storage_bindings" &&
        name !== "exomem_cloud_imports" &&
        name !== "exomem_cloud_exports" &&
        name !== "exomem_cloud_export_attempts" &&
        name !== "exomem_cloud_issued_entries" &&
        name !== "exomem_tenant_lock_keys" &&
        name !== "exomem_tenant_lock_challenges" &&
        name !== "exomem_tenant_lock_wraps" &&
        name !== "exomem_tenant_lock_password_failures" &&
        name !== "exomem_tenant_lock_home_notices" &&
        name !== "exomem_tenant_lock_waits" &&
        !(name in LOCKED_TABLE_RIGHTS)
    );
    assert.ok(
      nonCloudTables.length > 10,
      "sanity: the schema of record has plenty of non-Cloud tables"
    );
    const privileges = await tablePrivileges("substrate_app", nonCloudTables);
    for (const name of nonCloudTables) {
      const grant = privileges[name]!;
      assert.ok(grant.select, `substrate_app should SELECT on ${name}`);
      assert.ok(grant.insert, `substrate_app should INSERT on ${name}`);
      assert.ok(grant.update, `substrate_app should UPDATE on ${name}`);
      assert.ok(grant.delete, `substrate_app should DELETE on ${name}`);
    }

    const lockedPrivileges = await tablePrivileges("substrate_app", Object.keys(LOCKED_TABLE_RIGHTS));
    for (const [name, expected] of Object.entries(LOCKED_TABLE_RIGHTS)) {
      assert.deepEqual(lockedPrivileges[name], expected, `substrate_app's rights on ${name}`);
    }

    // One real INSERT/DELETE round trip, not just has_table_privilege: a
    // simple table with no NOT NULL foreign keys.
    const host = `grant-roundtrip-${randomUUID()}.example.test`;
    await appPool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('claude', $1)",
      [host]
    );
    const found = await ownerPool!.query(
      "SELECT 1 FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1",
      [host]
    );
    assert.equal(found.rowCount, 1);
    await appPool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    const gone = await ownerPool!.query(
      "SELECT 1 FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1",
      [host]
    );
    assert.equal(gone.rowCount, 0);
  });

  it("keeps the only active writer fence under the protected executor role", async () => {
    const table = "exomem_cloud_writer_fences";
    const fencedCell = randomCloudCellId();
    const executor = new Pool({ connectionString: roleUrl(databaseUrl!, WRITER_EXECUTOR_ROLE) });
    try {
      const binding = await bindingOf(fencedCell);
      const request = (attempt: string) =>
        executor.query(
          `INSERT INTO exomem_cloud_writer_fences
           (writer_id, attempt_id, cell_id, operation, storage_binding_id, permit_until)
         VALUES ($1, $2, $3, 'restore', $4, now() + interval '1 minute')
         ON CONFLICT DO NOTHING RETURNING fence_generation`,
          [randomUUID(), attempt, fencedCell, binding]
        );
      const reservations = await Promise.all([request(randomUUID()), request(randomUUID())]);
      assert.equal(reservations.filter((result) => result.rowCount === 1).length, 1);
      for (const runtime of [appPool!, cellctlPool!, gatewayPool!]) {
        await assert.rejects(runtime.query("SELECT attempt_id FROM exomem_cloud_writer_fences"), {
          code: "42501",
        });
      }
      await assert.rejects(executor.query("DELETE FROM exomem_cloud_writer_fences"), {
        code: "42501",
      });
      const grants = await tablePrivileges(WRITER_EXECUTOR_ROLE, [table]);
      assert.deepEqual(grants[table], {
        select: true,
        insert: false,
        update: false,
        delete: false,
      });
    } finally {
      await executor.end();
    }
  });

  it("keeps the storage binding record under the protected executor role and advances it only with its successor", async () => {
    const table = "exomem_cloud_storage_bindings";
    const executor = new Pool({ connectionString: roleUrl(databaseUrl!, WRITER_EXECUTOR_ROLE) });
    const cell = randomCloudCellId();
    const physical = (letter: string) =>
      [6, 4, 4, 4, 4, 4, 6].map((length) => letter.repeat(length)).join("-");
    const record = (
      id: string,
      boundCell: string,
      handle: string,
      physicalUuid: string | null,
      previous: string | null = null
    ) =>
      executor.query(
        `INSERT INTO exomem_cloud_storage_bindings
           (storage_binding_id, cell_id, previous_binding_id, provider, csi_volume_handle, physical_uuid, lineage,
            namespace_uid, claim_uid, volume_uid)
         VALUES ($1, $2, $6, 'topolvm', $3, $4, $5, $7, $8, $9) RETURNING storage_binding_id`,
        [
          id,
          boundCell,
          handle,
          physicalUuid,
          [physical("b")],
          previous,
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ]
      );
    const first = randomUUID();
    try {
      assert.equal((await record(first, cell, "volume-a", physical("a"))).rowCount, 1);

      // Neither the controller, the gateway nor Substrate's own role can read or write the record.
      for (const runtime of [appPool!, cellctlPool!, gatewayPool!]) {
        await assert.rejects(runtime.query("SELECT cell_id FROM exomem_cloud_storage_bindings"), {
          code: "42501",
        });
        await assert.rejects(
          runtime.query("UPDATE exomem_cloud_storage_bindings SET replacement_binding_id = $1", [
            randomUUID(),
          ]),
          { code: "42501" }
        );
        await assert.rejects(
          runtime.query(
            `INSERT INTO exomem_cloud_storage_bindings
               (storage_binding_id, cell_id, provider, csi_volume_handle, physical_uuid, namespace_uid, claim_uid, volume_uid)
             VALUES ($1, $2, 'topolvm', 'forged', $3, $4, $4, $4)`,
            [randomUUID(), cell, physical("f"), randomUUID()]
          ),
          { code: "42501" }
        );
      }
      assert.deepEqual((await tablePrivileges(WRITER_EXECUTOR_ROLE, [table]))[table], {
        select: true,
        insert: false,
        update: false,
        delete: false,
      });
      await assert.rejects(executor.query("DELETE FROM exomem_cloud_storage_bindings"), {
        code: "42501",
      });
      // The executor can name no identity column in an update, and even the owner cannot change recorded identity.
      await assert.rejects(
        executor.query(
          "UPDATE exomem_cloud_storage_bindings SET csi_volume_handle = 'other' WHERE storage_binding_id = $1",
          [first]
        ),
        { code: "42501" }
      );
      await assert.rejects(
        ownerPool!.query(
          "UPDATE exomem_cloud_storage_bindings SET physical_uuid = $2 WHERE storage_binding_id = $1",
          [first, physical("c")]
        ),
        { code: "23514" }
      );

      // One current binding per cell, and no provider volume current for two cells.
      await assert.rejects(record(randomUUID(), cell, "volume-b", physical("d")), {
        code: "23505",
      });
      await assert.rejects(record(randomUUID(), randomCloudCellId(), "volume-a", physical("d")), {
        code: "23505",
      });
      await assert.rejects(record(randomUUID(), randomCloudCellId(), "volume-d", physical("a")), {
        code: "23505",
      });

      // A binding is superseded only together with its exact successor, for the same cell.
      await assert.rejects(
        executor.query(
          "UPDATE exomem_cloud_storage_bindings SET replacement_binding_id = $2 WHERE storage_binding_id = $1",
          [first, randomUUID()]
        ),
        { code: "23503" }
      );
      const second = randomUUID();
      const advance = async (boundCell: string) => {
        const client = await executor.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "UPDATE exomem_cloud_storage_bindings SET replacement_binding_id = $2 WHERE storage_binding_id = $1",
            [first, second]
          );
          await client.query(
            `INSERT INTO exomem_cloud_storage_bindings
               (storage_binding_id, cell_id, previous_binding_id, provider, csi_volume_handle, physical_uuid, namespace_uid, claim_uid, volume_uid)
             VALUES ($1, $2, $3, 'topolvm', 'volume-e', $4, $5, $5, $5)`,
            [second, boundCell, first, physical("e"), randomUUID()]
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      };
      await assert.rejects(advance(randomCloudCellId()), { code: "23503" });
      await advance(cell);
      const state = await ownerPool!.query<{ id: string; current: boolean; stamped: boolean }>(
        `SELECT storage_binding_id AS id, replacement_binding_id IS NULL AS current, superseded_at IS NOT NULL AS stamped
         FROM exomem_cloud_storage_bindings WHERE cell_id = $1 ORDER BY created_at`,
        [cell]
      );
      assert.deepEqual(state.rows, [
        { id: first, current: false, stamped: true },
        { id: second, current: true, stamped: false },
      ]);
      // The superseded binding stays as it was recorded, successor included.
      await assert.rejects(
        executor.query(
          "UPDATE exomem_cloud_storage_bindings SET replacement_binding_id = $2 WHERE storage_binding_id = $1",
          [first, randomUUID()]
        ),
        { code: "23514" }
      );
    } finally {
      await executor.end();
    }
  });

  it("lets a fence or an enrolled cell name only a storage binding recorded for its own cell", async () => {
    const [cellA, cellB] = [randomCloudCellId(), randomCloudCellId()];
    for (const id of [cellA, cellB]) {
      await ownerPool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
        [id, await newTenant()]
      );
    }
    const [bindingA, bindingB] = [await bindingOf(cellA), await bindingOf(cellB)];
    const fence = (cell: string, binding: string) =>
      executorPool!.query(
        `INSERT INTO exomem_cloud_writer_fences
           (writer_id, attempt_id, cell_id, operation, storage_binding_id, permit_until)
         VALUES ($1, $2, $3, 'restore', $4, now() + interval '1 minute')`,
        [randomUUID(), randomUUID(), cell, binding]
      );
    await assert.rejects(fence(cellA, bindingB), { code: "23503" });
    await assert.rejects(fence(cellA, randomUUID()), { code: "23503" });
    assert.equal((await fence(cellA, bindingA)).rowCount, 1);

    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET legacy_imports_fenced_at = now() WHERE cell_id = $1",
      [cellA]
    );
    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET legacy_import_retirement_evidence_id = $2 WHERE cell_id = $1",
      [cellA, randomUUID()]
    );
    const enrol = (binding: string) =>
      ownerPool!.query(
        "UPDATE exomem_cloud_cells SET import_storage_binding_id = $2 WHERE cell_id = $1",
        [cellA, binding]
      );
    await assert.rejects(enrol(bindingB), { code: "23503" });
    assert.equal((await enrol(bindingA)).rowCount, 1);
  });

  it("keeps tenant-lock keys and challenges control-plane-only, with no delete or controller/gateway access", async () => {
    const tables = ["exomem_tenant_lock_keys", "exomem_tenant_lock_challenges"] as const;
    const app = await tablePrivileges("substrate_app", tables);
    const cellctl = await tablePrivileges("exomem_cellctl", tables);
    const gateway = await tablePrivileges("exomem_gateway", tables);
    for (const table of tables) {
      assert.deepEqual(app[table], { select: true, insert: true, update: false, delete: false });
      assert.deepEqual(cellctl[table], {
        select: false,
        insert: false,
        update: false,
        delete: false,
      });
      assert.deepEqual(gateway[table], {
        select: false,
        insert: false,
        update: false,
        delete: false,
      });
    }
    const { rows } = await ownerPool!.query(
      `SELECT
         has_function_privilege('substrate_app', 'exomem_cloud_active_cell_id(uuid)', 'EXECUTE') AS app,
         has_function_privilege('exomem_gateway', 'exomem_cloud_active_cell_id(uuid)', 'EXECUTE') AS gateway,
         has_function_privilege('exomem_cellctl', 'exomem_cloud_active_cell_id(uuid)', 'EXECUTE') AS cellctl,
         (SELECT p.proacl::text FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace WHERE n.nspname = current_schema() AND p.proname = 'exomem_cloud_active_cell_id') AS acl`
    );
    assert.equal(rows[0]!.app, true);
    assert.equal(rows[0]!.gateway, true);
    assert.equal(rows[0]!.cellctl, false);
    assert.doesNotMatch(String(rows[0]!.acl), /(^|[,{])=X\//);

    const tenant = await newTenant();
    const owner = (
      await ownerPool!.query("SELECT owner_user_id FROM exomem_tenants WHERE id = $1", [tenant])
    ).rows[0]!.owner_user_id;
    const session = randomUUID();
    const cell = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')",
      [session, owner, tenant, randomBytes(32), randomBytes(32)]
    );
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cell, tenant]
    );
    await ownerPool!.query(
      "INSERT INTO exomem_tenant_lock_keys (cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at, key_check_value, root_key_version, warning_acknowledged_at) VALUES ($1, $2, $3, now(), $4, 1, now())",
      [cell, tenant, randomBytes(32), randomBytes(16)]
    );
    await ownerPool!.query(
      "INSERT INTO exomem_tenant_lock_challenges (challenge_digest, tenant_id, session_id, cell_id, operation, argument_hash, expires_at) VALUES ($1, $2, $3, $4, 'registerCeremonyKey', $5, now() + interval '5 minutes')",
      [randomBytes(32), tenant, session, cell, randomBytes(32)]
    );
    const keyUpdateColumns = await ownerPool!.query<{ column_name: string }>(
      `SELECT DISTINCT column_name
       FROM information_schema.column_privileges
       WHERE table_schema = current_schema() AND table_name = 'exomem_tenant_lock_keys'
         AND grantee = 'substrate_app' AND privilege_type = 'UPDATE'
       ORDER BY column_name`
    );
    assert.deepEqual(
      keyUpdateColumns.rows.map((row) => row.column_name),
      [
        "ceremony_key_registered_at",
        "ceremony_public_key",
        "enable_notice_queued_at",
        "first_tenant_locked_statement_at",
        "key_check_value",
        "mode_statement_generation",
        "saved_code_confirmed_at",
        "updated_at",
      ]
    );
    assert.equal(
      (
        await appPool!.query(
          "UPDATE exomem_tenant_lock_keys SET ceremony_public_key = $1, key_check_value = $2, ceremony_key_registered_at = now(), updated_at = now() WHERE cell_id = $3",
          [randomBytes(32), randomBytes(16), cell]
        )
      ).rowCount,
      1
    );
    // The registration upsert names every column it may update on a conflict, and PostgreSQL checks
    // those privileges when it plans the statement, so a column outside the grant fails even a first
    // registration. This mirrors the statement in registerTenantLockCeremonyKey; keep them in step.
    assert.equal(
      (
        await appPool!.query(
          `INSERT INTO exomem_tenant_lock_keys (cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at, key_check_value, root_key_version, warning_acknowledged_at)
           VALUES ($1, $2, $3, now(), $4, 1, now())
           ON CONFLICT (cell_id) DO UPDATE SET
             ceremony_public_key = EXCLUDED.ceremony_public_key,
             ceremony_key_registered_at = EXCLUDED.ceremony_key_registered_at,
             key_check_value = EXCLUDED.key_check_value,
             saved_code_confirmed_at = NULL,
             updated_at = now()
           WHERE exomem_tenant_lock_keys.first_tenant_locked_statement_at IS NULL
           RETURNING cell_id`,
          [cell, tenant, randomBytes(32), randomBytes(16)]
        )
      ).rowCount,
      1
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_tenant_lock_keys SET root_key_version = 2 WHERE cell_id = $1", [
        cell,
      ]),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_tenant_lock_keys SET warning_acknowledged_at = now() WHERE cell_id = $1",
        [cell]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_tenant_lock_keys SET tenant_id = tenant_id WHERE cell_id = $1",
        [cell]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_tenant_lock_challenges SET argument_hash = $1 WHERE tenant_id = $2",
        [randomBytes(32), tenant]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_tenant_lock_challenges SET session_id = session_id WHERE tenant_id = $1",
        [tenant]
      ),
      { code: "42501" }
    );
    assert.equal(
      (
        await appPool!.query(
          "UPDATE exomem_tenant_lock_keys SET mode_statement_generation = 1, first_tenant_locked_statement_at = now(), updated_at = now() WHERE cell_id = $1",
          [cell]
        )
      ).rowCount,
      1
    );
    assert.equal(
      (
        await appPool!.query(
          "UPDATE exomem_tenant_lock_challenges SET consumed_at = now() WHERE tenant_id = $1",
          [tenant]
        )
      ).rowCount,
      1
    );
  });

  it("keeps tenant-lock wraps and password failures control-plane-only with their narrow write shapes", async () => {
    const tables = [
      "exomem_tenant_lock_wraps",
      "exomem_tenant_lock_password_failures",
      "exomem_tenant_lock_home_notices",
    ] as const;
    const app = await tablePrivileges("substrate_app", tables);
    const cellctl = await tablePrivileges("exomem_cellctl", tables);
    const gateway = await tablePrivileges("exomem_gateway", tables);
    assert.deepEqual(app.exomem_tenant_lock_wraps, {
      select: true,
      insert: true,
      update: false,
      delete: true,
    });
    assert.deepEqual(app.exomem_tenant_lock_password_failures, {
      select: true,
      insert: true,
      update: false,
      delete: false,
    });
    assert.deepEqual(app.exomem_tenant_lock_home_notices, {
      select: true,
      insert: true,
      update: false,
      delete: false,
    });
    for (const table of tables) {
      assert.deepEqual(cellctl[table], {
        select: false,
        insert: false,
        update: false,
        delete: false,
      });
      assert.deepEqual(gateway[table], {
        select: false,
        insert: false,
        update: false,
        delete: false,
      });
    }
    // The gateway's token lookup reads exactly these columns for the lock's reply notice: a
    // missing one fails every lookup while the lock is on.
    await gatewayPool!.query(
      "SELECT tenant_id, operation, state, requested_at, due_at, closes_at FROM exomem_tenant_lock_waits LIMIT 0"
    );
    await gatewayPool!.query(
      "SELECT tenant_id, change, operation, occurred_at FROM exomem_tenant_lock_home_notices LIMIT 0"
    );
    await assert.rejects(
      gatewayPool!.query("SELECT dedupe_key FROM exomem_tenant_lock_home_notices LIMIT 0"),
      { code: "42501" }
    );
    await assert.rejects(appPool!.query("DELETE FROM exomem_tenant_lock_password_failures"), {
      code: "42501",
    });
    await assert.rejects(appPool!.query("DELETE FROM exomem_tenant_lock_home_notices"), {
      code: "42501",
    });
    await assert.rejects(
      appPool!.query("UPDATE exomem_tenant_lock_wraps SET ciphertext = $1", [randomBytes(61)]),
      { code: "42501" }
    );
    const updateColumns = async (table: string) =>
      (
        await ownerPool!.query<{ column_name: string }>(
          `SELECT DISTINCT column_name
           FROM information_schema.column_privileges
           WHERE table_schema = current_schema() AND table_name = $1
             AND grantee = 'substrate_app' AND privilege_type = 'UPDATE'
           ORDER BY column_name`,
          [table]
        )
      ).rows.map((row) => row.column_name);
    assert.deepEqual(await updateColumns("exomem_tenant_lock_wraps"), [
      "code_key_id",
      "pending_code_key_kind",
      "pending_code_key_public_key",
      "pending_code_key_version",
    ]);
    assert.deepEqual(await updateColumns("exomem_tenant_lock_password_failures"), [
      "cell_id",
      "failures",
      "notice_queued_at",
      "paused_until",
      "updated_at",
      "window_started_at",
    ]);
    assert.deepEqual(await updateColumns("exomem_tenant_lock_home_notices"), ["seen_at"]);
    assert.equal(
      (
        await appPool!.query(
          "UPDATE exomem_tenant_lock_wraps SET code_key_id = code_key_id, pending_code_key_kind = pending_code_key_kind, pending_code_key_version = pending_code_key_version, pending_code_key_public_key = pending_code_key_public_key"
        )
      ).rowCount,
      0
    );
    assert.equal(
      (
        await appPool!.query(
          "UPDATE exomem_tenant_lock_password_failures SET cell_id = cell_id, window_started_at = window_started_at, failures = failures, paused_until = paused_until, notice_queued_at = notice_queued_at, updated_at = now()"
        )
      ).rowCount,
      0
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_tenant_lock_password_failures SET tenant_id = tenant_id"),
      { code: "42501" }
    );
    assert.equal(
      (
        await appPool!.query(
          "UPDATE exomem_tenant_lock_home_notices SET seen_at = now() WHERE false"
        )
      ).rowCount,
      0
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_tenant_lock_home_notices SET retry_at = retry_at"),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_tenant_lock_home_notices SET tenant_id = tenant_id"),
      { code: "42501" }
    );
  });

  it("lets the application start a lock wait only at the database's own request time and state", async () => {
    const insertColumns = (
      await ownerPool!.query<{ column_name: string }>(
        `SELECT DISTINCT column_name
         FROM information_schema.column_privileges
         WHERE table_schema = current_schema() AND table_name = 'exomem_tenant_lock_waits'
           AND grantee = 'substrate_app' AND privilege_type = 'INSERT'
         ORDER BY column_name`
      )
    ).rows.map((row) => row.column_name);
    assert.deepEqual(insertColumns, [
      "cell_id",
      "closes_at",
      "due_at",
      "operation",
      "start_notified_at",
      "tenant_id",
    ]);
    const tenantId = await newTenant();
    const cell = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cell, tenantId]
    );
    // A backdated request or a stored matured state would pass the floor without waiting.
    await assert.rejects(
      appPool!.query(
        `INSERT INTO exomem_tenant_lock_waits (cell_id, tenant_id, operation, requested_at, due_at, closes_at)
         VALUES ($1, $2, 'export', now() - interval '72 hours', now(), now() + interval '72 hours')`,
        [cell, tenantId]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        `INSERT INTO exomem_tenant_lock_waits (cell_id, tenant_id, operation, state, due_at, closes_at)
         VALUES ($1, $2, 'export', 'matured', now() + interval '72 hours', now() + interval '144 hours')`,
        [cell, tenantId]
      ),
      { code: "42501" }
    );
    const started = await appPool!.query(
      `INSERT INTO exomem_tenant_lock_waits (cell_id, tenant_id, operation, due_at, closes_at, start_notified_at)
       VALUES ($1, $2, 'export', now() + interval '72 hours', now() + interval '144 hours', now())
       RETURNING state`,
      [cell, tenantId]
    );
    assert.equal(started.rows[0]!.state, "waiting");

    // The trigger that ends a deleted cell's waits runs as the deleting role: without its grant
    // every deletion of a cell with a live wait would fail.
    await appPool!.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
      [cell]
    );
    const ended = await ownerPool!.query(
      "SELECT state, cancel_reason FROM exomem_tenant_lock_waits WHERE cell_id = $1",
      [cell]
    );
    assert.deepEqual(ended.rows, [{ state: "cancelled", cancel_reason: "cell_deleted" }]);
  });

  it("lets only the executor take a cell through the enrolment updates that the 0103 guard allows", async () => {
    const cell = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cell, await newTenant()]
    );
    const binding = await bindingOf(cell);
    const steps: Array<[string, unknown[]]> = [
      ["UPDATE exomem_cloud_cells SET legacy_imports_fenced_at = now() WHERE cell_id = $1", [cell]],
      [
        "UPDATE exomem_cloud_cells SET legacy_import_retirement_evidence_id = $2 WHERE cell_id = $1",
        [cell, randomUUID()],
      ],
      [
        `UPDATE exomem_cloud_cells SET import_storage_binding_id = $2, import_serving_pod_uid = $3,
           import_serving_pod_ip = '10.1.2.3' WHERE cell_id = $1`,
        [cell, binding, randomUUID()],
      ],
    ];
    for (const runtime of [appPool!, cellctlPool!, gatewayPool!]) {
      for (const [text, values] of steps)
        await assert.rejects(runtime.query(text, values), { code: "42501" });
    }
    // The guard reads imports as its caller, so the executor needs those columns to complete the last step.
    for (const [text, values] of steps)
      assert.equal((await executorPool!.query(text, values)).rowCount, 1);
    // The grant is the enrolment columns and nothing else on the cell.
    await assert.rejects(
      executorPool!.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1",
        [cell]
      ),
      { code: "42501" }
    );
  });

  // Migration 0115. Containment rests on the executor being the only writer of the publication record, so
  // this proves each role against real grants after a blanket grant and a rerun, which is what a table
  // created later inherits.
  it("lets only the executor write an export attempt, and Substrate only read it", async () => {
    await ownerPool!.query(
      "GRANT ALL ON exomem_cloud_export_attempts TO substrate_app, exomem_cellctl, exomem_gateway, PUBLIC"
    );
    await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });
    const fixture = await newProtectedExport();
    await openExportAttempt(fixture);

    assert.equal(
      (
        await appPool!.query("SELECT 1 FROM exomem_cloud_export_attempts WHERE export_id = $1", [
          fixture.exportId,
        ])
      ).rowCount,
      1
    );
    for (const runtime of [cellctlPool!, gatewayPool!]) {
      await assert.rejects(runtime.query("SELECT export_id FROM exomem_cloud_export_attempts"), {
        code: "42501",
      });
    }
    for (const runtime of [appPool!, cellctlPool!, gatewayPool!]) {
      await assert.rejects(
        runtime.query(
          "UPDATE exomem_cloud_export_attempts SET ended_at = now() WHERE export_id = $1",
          [fixture.exportId]
        ),
        { code: "42501" }
      );
      await assert.rejects(runtime.query("DELETE FROM exomem_cloud_export_attempts"), {
        code: "42501",
      });
      await assert.rejects(
        runtime.query(
          `INSERT INTO exomem_cloud_export_attempts (export_id, cell_id, source_binding_id, authority_until)
           VALUES ($1, $2, $3, now() + interval '1 hour')`,
          [randomUUID(), fixture.cell, fixture.binding]
        ),
        { code: "42501" }
      );
    }

    // The executor writes every phase and outcome column and none of the identity columns.
    const columns = await ownerPool!.query<{ column_name: string; can_update: boolean }>(
      `SELECT column_name,
              has_column_privilege('exomem_executor', 'exomem_cloud_export_attempts', column_name, 'UPDATE') AS can_update
       FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'exomem_cloud_export_attempts'`
    );
    assert.deepEqual(
      columns.rows
        .filter((column) => !column.can_update)
        .map((column) => column.column_name)
        .sort(),
      ["authority_until", "cell_id", "created_at", "export_id", "source_binding_id"]
    );
    await assert.rejects(executorPool!.query("DELETE FROM exomem_cloud_export_attempts"), {
      code: "42501",
    });

    // The executor reads six export columns and writes none: the guard locks the export row itself.
    const exportColumns = await ownerPool!.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'exomem_cloud_exports'
         AND has_column_privilege('exomem_executor', 'exomem_cloud_exports', column_name, 'SELECT')
       ORDER BY column_name`
    );
    assert.deepEqual(
      exportColumns.rows.map((column) => column.column_name),
      ["cell_id", "export_id", "observed_state", "operation_grant", "recipient", "requested_state"]
    );
    await assert.rejects(
      executorPool!.query(
        "UPDATE exomem_cloud_exports SET requested_state = 'superseded' WHERE export_id = $1",
        [fixture.exportId]
      ),
      { code: "42501" }
    );
    await assert.rejects(executorPool!.query("SELECT download_url FROM exomem_cloud_exports"), {
      code: "42501",
    });
  });

  it("publishes an export attempt only for a requested export of its own cell, from its current binding and inside its window", async () => {
    // A complete attempt of a requested export publishes, and keeps what it recorded.
    const published = await newProtectedExport();
    await openExportAttempt(published);
    await completeExportAttempt(published.exportId);
    assert.equal((await publishExportAttempt(published.exportId)).rowCount, 1);
    await assert.rejects(
      executorPool!.query(
        "UPDATE exomem_cloud_export_attempts SET version_id = 'version-2' WHERE export_id = $1",
        [published.exportId]
      ),
      { code: "23514" }
    );
    await assert.rejects(
      executorPool!.query(
        "UPDATE exomem_cloud_export_attempts SET pack_pod_uid = $2 WHERE export_id = $1",
        [published.exportId, randomUUID()]
      ),
      { code: "23514" }
    );
    // An ended attempt records nothing but its remote removal, once.
    await executorPool!.query(
      "UPDATE exomem_cloud_export_attempts SET ended_at = now() WHERE export_id = $1",
      [published.exportId]
    );
    await assert.rejects(
      executorPool!.query(
        "UPDATE exomem_cloud_export_attempts SET upload_id = 'upload-2' WHERE export_id = $1",
        [published.exportId]
      ),
      { code: "23514" }
    );
    assert.equal(
      (
        await executorPool!.query(
          "UPDATE exomem_cloud_export_attempts SET remote_removed_at = now() WHERE export_id = $1",
          [published.exportId]
        )
      ).rowCount,
      1
    );

    // A supersede that committed first leaves nothing to publish.
    const superseded = await newProtectedExport();
    await openExportAttempt(superseded);
    await completeExportAttempt(superseded.exportId);
    await ownerPool!.query(
      "UPDATE exomem_cloud_exports SET requested_state = 'superseded' WHERE export_id = $1",
      [superseded.exportId]
    );
    await assert.rejects(
      publishExportAttempt(superseded.exportId),
      /only a requested export can be published/
    );

    // A replaced source binding means the pack read a volume the cell no longer owns.
    const replaced = await newProtectedExport();
    await openExportAttempt(replaced);
    await completeExportAttempt(replaced.exportId);
    const successor = randomUUID();
    const client = await executorPool!.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE exomem_cloud_storage_bindings SET replacement_binding_id = $2 WHERE storage_binding_id = $1",
        [replaced.binding, successor]
      );
      await client.query(
        `INSERT INTO exomem_cloud_storage_bindings
           (storage_binding_id, cell_id, previous_binding_id, provider, csi_volume_handle, namespace_uid, claim_uid, volume_uid)
         VALUES ($1, $2, $3, 'hetzner', $4, $5, $6, $7)`,
        [
          successor,
          replaced.cell,
          replaced.binding,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ]
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await assert.rejects(
      publishExportAttempt(replaced.exportId),
      /source binding is no longer current/
    );

    // The grant's window closes at its expiry, even for a request already holding the row.
    const lapsed = await newProtectedExport();
    await openExportAttempt(lapsed, "1 second");
    await completeExportAttempt(lapsed.exportId);
    // The same window stops a phase that has not begun and still stops publication, while the late
    // record of an object the store already holds stays writable until the attempt ends.
    const closing = await newProtectedExport();
    await openExportAttempt(closing, "1 second");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await assert.rejects(publishExportAttempt(lapsed.exportId), /authority window has closed/);
    assert.equal(
      (
        await executorPool!.query(
          `UPDATE exomem_cloud_export_attempts
           SET upload_id = 'upload-1', sealed_bytes = 12582912, sealed_sha256 = $2, sealed_parts = 3,
               version_id = 'version-1', completed_at = now()
           WHERE export_id = $1`,
          [closing.exportId, "c".repeat(64)]
        )
      ).rowCount,
      1
    );
    await assert.rejects(
      executorPool!.query(
        "UPDATE exomem_cloud_export_attempts SET upload_pod_uid = $2 WHERE export_id = $1",
        [closing.exportId, randomUUID()]
      ),
      /authority window has closed/
    );
    await assert.rejects(publishExportAttempt(closing.exportId), /authority window has closed/);
    await executorPool!.query(
      "UPDATE exomem_cloud_export_attempts SET ended_at = now() WHERE export_id = $1",
      [closing.exportId]
    );
    assert.equal(
      (
        await executorPool!.query(
          "UPDATE exomem_cloud_export_attempts SET remote_removed_at = now() WHERE export_id = $1",
          [closing.exportId]
        )
      ).rowCount,
      1
    );

    // A deleted cell takes no attempt and no publication: its purge stamp must stay true.
    const deletedBefore = await newProtectedExport();
    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
      [deletedBefore.cell]
    );
    await assert.rejects(openExportAttempt(deletedBefore), /deleted cell takes no export attempt/);
    const deletedDuring = await newProtectedExport();
    await openExportAttempt(deletedDuring);
    await completeExportAttempt(deletedDuring.exportId);
    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
      [deletedDuring.cell]
    );
    await assert.rejects(
      publishExportAttempt(deletedDuring.exportId),
      /deleted cell takes no export attempt/
    );

    // An attempt belongs to a protected export of its own cell, and to no legacy export.
    const other = await newProtectedExport();
    await assert.rejects(
      executorPool!.query(
        `INSERT INTO exomem_cloud_export_attempts (export_id, cell_id, source_binding_id, authority_until)
         VALUES ($1, $2, $3, now() + interval '1 hour')`,
        [other.exportId, published.cell, published.binding]
      ),
      /protected export of its own cell/
    );
    const legacyCell = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [legacyCell, await newTenant()]
    );
    const legacyExport = randomUUID();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_exports (export_id, cell_id) VALUES ($1, $2)",
      [legacyExport, legacyCell]
    );
    await assert.rejects(
      openExportAttempt({
        cell: legacyCell,
        exportId: legacyExport,
        binding: await bindingOf(legacyCell),
      }),
      /protected export of its own cell/
    );

    // Publication names a version and a seal, so a half-built attempt cannot carry a link.
    const unsealed = await newProtectedExport();
    await openExportAttempt(unsealed);
    await assert.rejects(publishExportAttempt(unsealed.exportId), { code: "23514" });

    // Each earlier phase must also have left its record: capture's Pod, the staging mount's identity and
    // the upload. The constraint, not the guard, refuses these, and it refuses each one alone.
    const skipped: [string, string[], string | null][] = [
      ["pause Pod", [], null],
      [
        "staging identity",
        [
          "staging_namespace_uid",
          "staging_claim_uid",
          "staging_volume_uid",
          "staging_provider",
          "staging_csi_volume_handle",
        ],
        randomUUID(),
      ],
      ["upload", ["upload_id"], randomUUID()],
    ];
    for (const [phase, omit, pausePodUid] of skipped) {
      const attempt = await newProtectedExport();
      await openExportAttempt(attempt, "1 hour", pausePodUid);
      await completeExportAttempt(attempt.exportId, omit);
      await assert.rejects(
        publishExportAttempt(attempt.exportId),
        {
          code: "23514",
          constraint: "exomem_export_attempt_publication_complete",
        },
        `a ${phase} that never ran`
      );
    }

    // The link cannot outlive the staging object, which expires with the provider's presign maximum.
    const longLink = await newProtectedExport();
    await openExportAttempt(longLink);
    await completeExportAttempt(longLink.exportId);
    await assert.rejects(publishExportAttempt(longLink.exportId, "8 days"), {
      code: "23514",
      constraint: "exomem_export_attempt_link_within_staging",
    });
    assert.equal((await publishExportAttempt(longLink.exportId, "7 days")).rowCount, 1);
  });

  // P-j: a deleted cell's protected exports are removed by the executor, which stamps the cell.
  it("lets only the executor stamp a deleted cell's protected exports as purged, and never a live cell", async () => {
    const live = randomCloudCellId();
    const deleted = randomCloudCellId();
    for (const [id, state] of [
      [live, "running"],
      [deleted, "deleted"],
    ]) {
      await ownerPool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, encrypted_exports_enrolled_at) VALUES ($1, $2, $3, now())",
        [id, await newTenant(), state]
      );
    }
    const stamp = (runtime: Pool, id: string) =>
      runtime.query(
        "UPDATE exomem_cloud_cells SET protected_exports_purged_at = now() WHERE cell_id = $1",
        [id]
      );
    for (const runtime of [appPool!, cellctlPool!, gatewayPool!]) {
      await assert.rejects(stamp(runtime, deleted), { code: "42501" });
    }
    await assert.rejects(stamp(executorPool!, live), { code: "23514" });
    assert.equal((await stamp(executorPool!, deleted)).rowCount, 1);
    const read = await executorPool!.query(
      "SELECT desired_state, encrypted_exports_enrolled_at IS NOT NULL AS enrolled, protected_exports_purged_at IS NOT NULL AS purged FROM exomem_cloud_cells WHERE cell_id = $1",
      [deleted]
    );
    assert.deepEqual(read.rows[0], { desired_state: "deleted", enrolled: true, purged: true });
    // Reading is cellctl's table-level SELECT, which the deletion wait relies on.
    assert.equal(
      (
        await cellctlPool!.query(
          "SELECT protected_exports_purged_at FROM exomem_cloud_cells WHERE cell_id = $1",
          [deleted]
        )
      ).rows[0].protected_exports_purged_at instanceof Date,
      true
    );
  });

  it("keeps retained evidence append-only and log-only credentials outside controller and gateway grants", async () => {
    const none = { select: false, insert: false, update: false, delete: false };
    const read = { ...none, select: true };
    const append = { ...read, insert: true };
    const authTables = Object.fromEntries(ACCESS_AUTH_TABLES.map((name) => [name, none]));
    assert.deepEqual(await tablePrivileges("substrate_app", ACCESS_RECORD_TABLES), {
      exomem_cloud_access_receipts: append,
      exomem_cloud_access_records: read,
      exomem_cloud_access_entries: read,
      exomem_cloud_placements: read,
    });
    assert.deepEqual(await tablePrivileges("exomem_cellctl", ACCESS_RECORD_TABLES), {
      exomem_cloud_access_receipts: { ...read, update: true },
      exomem_cloud_access_records: append,
      exomem_cloud_access_entries: append,
      exomem_cloud_placements: { ...append, update: true },
    });
    assert.deepEqual(
      await tablePrivileges("exomem_gateway", ACCESS_RECORD_TABLES),
      Object.fromEntries(ACCESS_RECORD_TABLES.map((name) => [name, none]))
    );
    assert.deepEqual(await tablePrivileges("exomem_cellctl", ACCESS_AUTH_TABLES), authTables);
    assert.deepEqual(await tablePrivileges("exomem_gateway", ACCESS_AUTH_TABLES), authTables);
    assert.deepEqual(
      await tablePrivileges("substrate_app", ACCESS_AUTH_TABLES),
      Object.fromEntries(
        ACCESS_AUTH_TABLES.map((name) => [name, { ...append, update: true, delete: true }])
      )
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_access_records SET target = 'changed'"),
      {
        code: "42501",
      }
    );
    await assert.rejects(cellctlPool!.query("DELETE FROM exomem_cloud_access_entries"), {
      code: "42501",
    });
    await assert.rejects(cellctlPool!.query("SELECT code_digest FROM exomem_cloud_access_grants"), {
      code: "42501",
    });
    await assert.rejects(gatewayPool!.query("SELECT 1 FROM exomem_cloud_access_records"), {
      code: "42501",
    });
  });

  it("lets substrate_app only read the issued entries, which mark its hand-run writes as direct", async () => {
    const none = { select: false, insert: false, update: false, delete: false };
    const issued = ["exomem_cloud_issued_entries"];
    assert.deepEqual(await tablePrivileges("substrate_app", issued), {
      exomem_cloud_issued_entries: { ...none, select: true },
    });
    assert.deepEqual(await tablePrivileges("exomem_cellctl", issued), {
      exomem_cloud_issued_entries: none,
    });
    assert.deepEqual(await tablePrivileges("exomem_gateway", issued), {
      exomem_cloud_issued_entries: none,
    });

    // A statement run by hand as the application role sets no issuer mark.
    const cell = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cell, await newTenant()]
    );
    const exportId = randomUUID();
    await appPool!.query(
      "INSERT INTO exomem_cloud_exports (export_id, cell_id, requested_state) VALUES ($1, $2, 'superseded')",
      [exportId, cell]
    );
    const { rows } = await appPool!.query(
      "SELECT kind, operation_id, signed, write_path FROM exomem_cloud_issued_entries WHERE cell_id = $1",
      [cell]
    );
    assert.deepEqual(rows, [
      { kind: "export", operation_id: exportId, signed: false, write_path: "direct" },
    ]);

    await assert.rejects(
      appPool!.query(
        "INSERT INTO exomem_cloud_issued_entries (cell_id, kind, operation_id, issued_at, signed, write_path) VALUES ($1, 'export', $2, now(), true, 'application')",
        [cell, randomUUID()]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_issued_entries SET write_path = 'application' WHERE cell_id = $1",
        [cell]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query("DELETE FROM exomem_cloud_issued_entries WHERE cell_id = $1", [cell]),
      { code: "42501" }
    );
  });

  // automate-cloud-releases D1: cellctl maps an image to its release through
  // the history; nothing but the release route's append may change it.
  it("lets exomem_cellctl read the image history and never write it, and substrate_app only append, and gives no service role the image change record", async () => {
    const none = { select: false, insert: false, update: false, delete: false };
    for (const role of ["substrate_app", "exomem_cellctl", "exomem_gateway"]) {
      assert.deepEqual(await tablePrivileges(role, ["exomem_cloud_image_changes"]), {
        exomem_cloud_image_changes: none,
      });
    }
    const history = ["exomem_cloud_image_history"];
    assert.deepEqual(await tablePrivileges("exomem_cellctl", history), {
      exomem_cloud_image_history: { ...none, select: true },
    });
    assert.deepEqual(await tablePrivileges("substrate_app", history), {
      exomem_cloud_image_history: { ...none, select: true, insert: true },
    });
    assert.deepEqual(await tablePrivileges("exomem_gateway", history), {
      exomem_cloud_image_history: none,
    });

    const image = `registry.example.test/exomem-cell@sha256:${"e".repeat(64)}`;
    await appPool!.query(
      "INSERT INTO exomem_cloud_image_history (image, release_tag) VALUES ($1, 'v1.0.0')",
      [image]
    );
    const read = await cellctlPool!.query(
      "SELECT release_tag FROM exomem_cloud_image_history WHERE image = $1",
      [image]
    );
    assert.equal(read.rows[0]?.release_tag, "v1.0.0");
    await assert.rejects(
      cellctlPool!.query(
        "INSERT INTO exomem_cloud_image_history (image) VALUES ('registry.example.test/other')"
      ),
      { code: "42501" }
    );
    await assert.rejects(
      cellctlPool!.query("UPDATE exomem_cloud_image_history SET release_tag = 'v9.0.0'"),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_image_history SET release_tag = 'v9.0.0'"),
      { code: "42501" }
    );
    await assert.rejects(appPool!.query("DELETE FROM exomem_cloud_image_history"), {
      code: "42501",
    });
  });

  it("runs a deploy release change and the rollout view AS substrate_app", async () => {
    const repository = "registry.example.test/exomem-cell";
    const previousRepository = process.env.EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY;
    process.env.EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY = repository;
    const image = `${repository}@sha256:${randomBytes(32).toString("hex")}`;

    async function appTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
      const client = await appPool!.connect();
      try {
        await client.query("BEGIN");
        const result = await callback(taggedSql(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    __setExomemSqlForTests(taggedSql(appPool!));
    __setExomemTransactionForTests(appTransaction);
    try {
      await applyCloudReleaseChanges({ cellImage: image, release: "v99.0.0" }, "deploy");
      const view = await getCloudRolloutView();
      assert.equal(view.cell_image, image);
      assert.equal(view.release, "v99.0.0");
    } finally {
      __setExomemSqlForTests(null);
      __setExomemTransactionForTests(null);
      // Later tests in this schema set cell_image themselves.
      await ownerPool!.query("DELETE FROM exomem_cloud_settings WHERE key = 'cell_image'");
      await ownerPool!.query("DELETE FROM exomem_cloud_image_history WHERE image = $1", [image]);
      if (previousRepository === undefined) delete process.env.EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY;
      else process.env.EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY = previousRepository;
    }
  });

  // D7: schema_migrations belongs to the migration runner. No runtime code
  // reads it, so substrate_app holds nothing on it, and a rerun of the
  // schema-wide grant never hands it back.
  it("gives substrate_app no privilege at all on schema_migrations", async () => {
    const privileges = await tablePrivileges("substrate_app", ["schema_migrations"]);
    assert.deepEqual(privileges.schema_migrations, {
      select: false,
      insert: false,
      update: false,
      delete: false,
    });
    await assert.rejects(
      appPool!.query("SELECT 1 FROM schema_migrations LIMIT 1"),
      /permission denied/
    );
  });

  it("grants substrate_app nothing extra on C1-C1d beyond the exact C1 privilege table -- no DELETE, no observed columns", async () => {
    const privileges = await tablePrivileges("substrate_app", C1_TABLES);
    for (const name of C1_TABLES) {
      // The C1 privilege table gives substrate_app SELECT on all four and a
      // narrow INSERT/UPDATE -- never DELETE. If the schema-wide grant had
      // leaked through (the REVOKE step not actually running, or running
      // before rather than after the schema-wide GRANT), DELETE would be
      // true here.
      assert.ok(privileges[name]!.select, `substrate_app should SELECT on ${name}`);
      assert.equal(privileges[name]!.delete, false, `substrate_app must not DELETE on ${name}`);
    }

    const tenantId = await newTenant();
    const id = cellId("h");
    await appPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await appPool!.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'read_only' WHERE cell_id = $1",
      [id]
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_cells SET observed_state = 'running' WHERE cell_id = $1",
        [id]
      ),
      /permission denied/
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET ready = true WHERE cell_id = $1", [id]),
      /permission denied/
    );
    await assert.rejects(
      appPool!.query("DELETE FROM exomem_cloud_cells WHERE cell_id = $1", [id]),
      /permission denied/
    );
  });

  // Item 5 / task 3.7, migration 0057: the cancellation-notice-sent claim
  // column substrate_app needs to run sendCloudCancellationNoticeOnce's
  // atomic UPDATE ... WHERE ... IS NULL claim.
  it("lets substrate_app claim the cancellation notice column", async () => {
    const tenantId = await newTenant();
    const id = cellId("n");
    await appPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await appPool!.query(
      "UPDATE exomem_cloud_cells SET cancellation_notice_sent_at = now() WHERE cell_id = $1",
      [id]
    );
    const { rows } = await ownerPool!.query(
      "SELECT cancellation_notice_sent_at FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.ok(rows[0]!.cancellation_notice_sent_at);
  });

  it("lets substrate_app mirror desired_state/status/deleted_at onto exomem_tenants via its ordinary schema-wide grant, but never the fence", async () => {
    const tenantId = await newTenant();
    await appPool!.query(
      "UPDATE exomem_tenants SET status = 'active', desired_state = 'running' WHERE id = $1",
      [tenantId]
    );
    await appPool!.query(
      "UPDATE exomem_tenants SET status = 'deleted', desired_state = 'deleted', deleted_at = now() WHERE id = $1",
      [tenantId]
    );
    const { rows } = await ownerPool!.query(
      "SELECT status, desired_state, deleted_at FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    assert.equal(rows[0]!.status, "deleted");
    assert.equal(rows[0]!.desired_state, "deleted");
    assert.ok(rows[0]!.deleted_at);
    // Full column access now -- the narrow column-scoped grant this round
    // used to carry is gone, subsumed by the schema-wide grant.
    const owner = await appPool!.query("SELECT owner_user_id FROM exomem_tenants WHERE id = $1", [
      tenantId,
    ]);
    assert.equal(owner.rowCount, 1);
  });

  it("lets substrate_app write C1b and only the owner-route fields of C1d, never C1c", async () => {
    await appPool!.query(
      "INSERT INTO exomem_cloud_settings (key, value) VALUES ('cell_image', '\"sha256:app\"'::jsonb)"
    );
    await appPool!.query("UPDATE exomem_cloud_rollout SET paused = true WHERE id = 1");
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_rollout SET last_good_image = 'x' WHERE id = 1"),
      /permission denied/
    );
    await assert.rejects(
      appPool!.query(
        "INSERT INTO exomem_cloud_capacity (node, cell_slots) VALUES ('node-app-denied', 1)"
      ),
      /permission denied/
    );
    await appPool!.query("UPDATE exomem_cloud_rollout SET paused = false WHERE id = 1");
  });

  it("lets exomem_cellctl write only C1 observed columns, never desired columns or an insert, and nothing schema-wide", async () => {
    const tenantId = await newTenant();
    const id = cellId("i");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET observed_state = 'running', ready = true WHERE cell_id = $1",
      [id]
    );
    await assert.rejects(
      cellctlPool!.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1",
        [id]
      ),
      /permission denied/
    );
    await assert.rejects(
      cellctlPool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
        [cellId("j"), tenantId]
      ),
      /permission denied/
    );
    await assert.rejects(
      cellctlPool!.query("SELECT 1 FROM exomem_tenants LIMIT 1"),
      /permission denied/
    );
  });

  // Migration 0084 (automate-cell-storage-deletion D1): cellctl relays the
  // deletion grant to the purge executors, so it reads the column -- and a
  // compromised cellctl must not mint or alter purge authority, so it never
  // writes it or the stop time. substrate_app's write is the only one.
  it("lets cellctl read the deletion grant and never write it or the stop time, while substrate_app writes the grant", async () => {
    const tenantId = await newTenant();
    const id = cellId("v");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'deleted')",
      [id, tenantId]
    );
    await appPool!.query("UPDATE exomem_cloud_cells SET deletion_grant = $2 WHERE cell_id = $1", [
      id,
      "grant-under-test",
    ]);
    const { rows } = await cellctlPool!.query(
      "SELECT deletion_grant FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.equal(rows[0]!.deletion_grant, "grant-under-test");
    await assert.rejects(
      cellctlPool!.query("UPDATE exomem_cloud_cells SET deletion_grant = $2 WHERE cell_id = $1", [
        id,
        "forged",
      ]),
      /permission denied/
    );
    await assert.rejects(
      cellctlPool!.query(
        "UPDATE exomem_cloud_cells SET deletion_stopped_at = now() WHERE cell_id = $1",
        [id]
      ),
      /permission denied/
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_cells SET deletion_stopped_at = now() WHERE cell_id = $1",
        [id]
      ),
      /permission denied/
    );
  });

  // D1's finality: once deleted, a cell's desired_state never changes again,
  // whatever role asks -- a revive would strand the purge authority the grant
  // already handed out. The same UPDATE on a live cell stays allowed.
  it("refuses any change to a deleted cell's desired_state, under every Cloud role", async () => {
    const tenantId = await newTenant();
    const id = cellId("u");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
      [id]
    );
    // substrate_app and the owner hold UPDATE on desired_state, so only the
    // trigger stands between them and a revive; cellctl holds no write on the
    // column at all, so its attempt dies earlier, at the privilege check.
    for (const pool of [appPool, ownerPool]) {
      await assert.rejects(
        pool!.query("UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1", [
          id,
        ]),
        /stays deleted/
      );
    }
    await assert.rejects(
      cellctlPool!.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1",
        [id]
      ),
      /permission denied/
    );
    // cellctl's observed report on the deleted row still lands (D4's stop time).
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET observed_state = 'deleted' WHERE cell_id = $1",
      [id]
    );
  });

  // D4's stop time is the first report that reads the cell deleted on both
  // sides, recorded by the trigger with the database clock under cellctl's
  // own role. Only this catches a stop time written from the app layer or
  // moved by a later report.
  it("records the stop time when cellctl's deleted report lands, and never moves it", async () => {
    const tenantId = await newTenant();
    const id = cellId("t");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'deleted')",
      [id, tenantId]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET observed_state = 'deleted', observed_generation = generation WHERE cell_id = $1",
      [id]
    );
    const { rows } = await ownerPool!.query(
      "SELECT deletion_stopped_at::text AS stopped FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    const first = rows[0]!.stopped;
    assert.ok(first, "the deleted report lands the stop time");
    // A second report must not move it, even inside one millisecond: compare
    // the stored text, and prove the later report's own timestamp came after.
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET observed_at = clock_timestamp() WHERE cell_id = $1",
      [id]
    );
    const { rows: again } = await ownerPool!.query(
      `SELECT deletion_stopped_at::text = $2 AS unmoved,
              deletion_stopped_at < observed_at AS earlier_than_report
       FROM exomem_cloud_cells WHERE cell_id = $1`,
      [id, first]
    );
    assert.deepEqual(again[0], { unmoved: true, earlier_than_report: true });
  });

  // A stored grant is write-once: a replace could move purge_after earlier,
  // and a clear stops the executors. substrate_app holds the column's only
  // write, so the trigger is what refuses it.
  it("refuses to replace or clear a stored deletion grant", async () => {
    const tenantId = await newTenant();
    const id = cellId("s");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'deleted')",
      [id, tenantId]
    );
    await appPool!.query(
      "UPDATE exomem_cloud_cells SET deletion_grant = 'first' WHERE cell_id = $1",
      [id]
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET deletion_grant = 'second' WHERE cell_id = $1", [
        id,
      ]),
      /write-once/
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET deletion_grant = NULL WHERE cell_id = $1", [
        id,
      ]),
      /write-once/
    );
    const { rows } = await cellctlPool!.query(
      "SELECT deletion_grant FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.equal(rows[0]!.deletion_grant, "first");
  });

  // The CHECK keeps purge authority off a live cell: a grant a live cell
  // carried would outlive any later deletion grace.
  it("refuses a deletion grant on a cell that is not deleted", async () => {
    const tenantId = await newTenant();
    const id = cellId("w");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET deletion_grant = 'x' WHERE cell_id = $1", [id]),
      /check constraint/
    );
  });

  it("keeps cell roots and retirement metadata writable only by cellctl, and hidden from the gateway", async () => {
    const tenantId = await newTenant();
    const id = cellId("z");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1,$2,'running')",
      [id, tenantId]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET cell_root_key_wrapped=$2,cell_root_key_version=1 WHERE cell_id=$1",
      [id, randomBytes(60)]
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_cells SET cell_root_key_wrapped=NULL,cell_root_key_version=NULL WHERE cell_id=$1",
        [id]
      ),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT cell_root_key_wrapped FROM exomem_cloud_cells WHERE cell_id=$1", [
        id,
      ]),
      /permission denied/
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET cell_root_key_wrapped=NULL,cell_root_key_version=NULL,content_keys_retired_at=now() WHERE cell_id=$1",
      [id]
    );
    await assert.rejects(
      cellctlPool!.query("UPDATE exomem_cloud_cells SET keys_expire_at=now() WHERE cell_id=$1", [
        id,
      ]),
      /check constraint/
    );
  });

  // Exomem make-cloud-cells-operator-resistant task 1.5: cellctl records what its listings observed
  // after a deletion. Without the grant every record fails in production and the owner status never
  // reports the copies expired; substrate_app must not forge them, and the gateway never reads them.
  it("lets cellctl record a deleted cell's listing evidence, and node snapshots only after the last live key", async () => {
    const tenantId = await newTenant();
    const id = cellId("e");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1,$2,'running')",
      [id, tenantId]
    );
    await assert.rejects(
      cellctlPool!.query(
        "UPDATE exomem_cloud_cells SET node_snapshots_cleared_at=now() WHERE cell_id=$1",
        [id]
      ),
      /check constraint/
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET last_live_key_destroyed_at=now(),backup_hidden_at=now(),backup_absent_at=now(),node_snapshots_cleared_at=now() WHERE cell_id=$1",
      [id]
    );
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET backup_absent_at=now() WHERE cell_id=$1", [id]),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT backup_absent_at FROM exomem_cloud_cells WHERE cell_id=$1", [id]),
      /permission denied/
    );
  });

  // Migration 0059 (Exomem move-cloud-cells-to-local-storage D10): cellctl
  // records the size it grew a local cell's volume to. Without the grant every
  // growth would fail in production; substrate_app must never write it.
  it("lets exomem_cellctl record a cell's grown size, and substrate_app cannot", async () => {
    const tenantId = await newTenant();
    const id = cellId("m");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET grown_storage_gib = 8 WHERE cell_id = $1",
      [id]
    );
    const { rows } = await ownerPool!.query(
      "SELECT grown_storage_gib FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.equal(rows[0]!.grown_storage_gib, 8);
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET grown_storage_gib = 12 WHERE cell_id = $1", [
        id,
      ]),
      /permission denied/
    );
  });

  // Migration 0081 (Exomem add-cloud-media-store D5): cellctl stores each cell's
  // media key bundle, wrapped under the cell root. The grants script revokes every
  // grant on the cell table after each migration run, so a grant that only the
  // migration wrote would be gone, and every bundle mint would fail in production.
  it("lets exomem_cellctl store a cell's media key bundle, and neither substrate_app nor the gateway can", async () => {
    const tenantId = await newTenant();
    const id = cellId("p");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const bundle = randomBytes(92);
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET media_key_wrapped = $2, media_key_version = 1 WHERE cell_id = $1",
      [id, bundle]
    );
    const { rows } = await cellctlPool!.query(
      "SELECT media_key_wrapped, media_key_version FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.deepEqual(rows[0], { media_key_wrapped: bundle, media_key_version: 1 });
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET media_key_wrapped = NULL WHERE cell_id = $1", [
        id,
      ]),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT media_key_wrapped FROM exomem_cloud_cells WHERE cell_id = $1", [
        id,
      ]),
      /permission denied/
    );
  });

  it("lets exomem_cellctl write C1c and its own C1d fields, never C1b", async () => {
    await cellctlPool!.query(
      "INSERT INTO exomem_cloud_capacity (node, cell_slots, attachments_used) VALUES ($1, 2, 0)",
      [`node-${randomUUID()}`]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_rollout SET last_good_image = 'sha256:cellctl' WHERE id = 1"
    );
    await assert.rejects(
      cellctlPool!.query(
        "INSERT INTO exomem_cloud_settings (key, value) VALUES ('rogue', '1'::jsonb)"
      ),
      /permission denied/
    );
  });

  it("lets the gateway read the identifier of a source connection and never the account names", async () => {
    await gatewayPool!.query(
      `SELECT identifier FROM exomem_source_connections
       WHERE tenant_id = gen_random_uuid() AND provider = 'listenbrainz'
         AND ended_at IS NULL AND expires_at > now()`
    );
    for (const statement of [
      "SELECT account FROM exomem_source_connections LIMIT 0",
      "SELECT earlier_account FROM exomem_source_connections LIMIT 0",
      "UPDATE exomem_source_connections SET ended_at = now()",
      "DELETE FROM exomem_source_connections",
    ]) {
      await assert.rejects(gatewayPool!.query(statement), { code: "42501" }, statement);
    }
    await assert.rejects(
      cellctlPool!.query("SELECT identifier FROM exomem_source_connections LIMIT 0"),
      { code: "42501" }
    );
    assert.deepEqual(
      (await tablePrivileges("substrate_app", ["exomem_source_connections"]))
        .exomem_source_connections,
      { select: true, insert: true, update: true, delete: true }
    );
  });

  it("lets the gateway read whether a service is on, and never change it", async () => {
    await gatewayPool!.query(
      `SELECT 1 FROM exomem_destination_switches
       WHERE tenant_id = gen_random_uuid() AND provider = 'soundiiz'`
    );
    for (const statement of [
      "SELECT turned_on_at FROM exomem_destination_switches LIMIT 0",
      "INSERT INTO exomem_destination_switches (tenant_id, provider) VALUES (gen_random_uuid(), 'soundiiz')",
      "UPDATE exomem_destination_switches SET provider = 'soundiiz'",
      "DELETE FROM exomem_destination_switches",
    ]) {
      await assert.rejects(gatewayPool!.query(statement), { code: "42501" }, statement);
    }
    await assert.rejects(
      cellctlPool!.query("SELECT tenant_id FROM exomem_destination_switches LIMIT 0"),
      { code: "42501" }
    );
    assert.deepEqual(
      (await tablePrivileges("substrate_app", ["exomem_destination_switches"]))
        .exomem_destination_switches,
      { select: true, insert: true, update: true, delete: true }
    );
  });

  it("lets exomem_gateway read only C1 routing columns, read/write rate-limit buckets, and nothing schema-wide", async () => {
    const tenantId = await newTenant();
    const id = cellId("k");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const routing = await gatewayPool!.query(
      "SELECT cell_id, tenant_id, desired_state FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.equal(routing.rows[0]!.cell_id, id);
    await assert.rejects(
      gatewayPool!.query("SELECT observed_state FROM exomem_cloud_cells WHERE cell_id = $1", [id]),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1",
        [id]
      ),
      /permission denied/
    );
    await gatewayPool!.query(
      `INSERT INTO exomem_rate_limit_buckets (scope, key_digest)
       VALUES ('exomem:gateway-test', $1)
       ON CONFLICT (scope, key_digest) DO UPDATE SET admitted_count = exomem_rate_limit_buckets.admitted_count + 1`,
      ["a".repeat(64)]
    );
    await gatewayPool!.query(
      `INSERT INTO exomem_rate_limit_buckets (scope, key_digest)
       VALUES ('exomem:gateway-test', $1)
       ON CONFLICT (scope, key_digest) DO UPDATE SET admitted_count = exomem_rate_limit_buckets.admitted_count + 1`,
      ["a".repeat(64)]
    );
    const bucket = await gatewayPool!.query(
      "SELECT admitted_count FROM exomem_rate_limit_buckets WHERE scope = 'exomem:gateway-test'"
    );
    assert.equal(bucket.rows[0]!.admitted_count, 2);
    await assert.rejects(
      gatewayPool!.query("SELECT 1 FROM exomem_cloud_settings LIMIT 1"),
      /permission denied/
    );
    // L3: exomem_gateway also reads the tenant's own status, column-scoped
    // exactly like every other table it runs findCloudOAuthAccessToken
    // against below, plus the narrow reviewer eligibility columns, never a write.
    const tenantRead = await gatewayPool!.query(
      "SELECT id, status FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    assert.equal(tenantRead.rows[0]!.id, tenantId);
    // Granted ahead of task 5.7, which makes the gateway refuse an MCP call while the account is
    // pending enrolment (migration 0112). It reads nothing else of the account's sign-in factors.
    await gatewayPool!.query("SELECT factors_pending_since FROM exomem_tenants WHERE id = $1", [
      tenantId,
    ]);
    await assert.rejects(
      gatewayPool!.query("SELECT webauthn_user_handle FROM exomem_tenants WHERE id = $1", [
        tenantId,
      ]),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT created_at FROM exomem_tenants WHERE id = $1", [tenantId]),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("UPDATE exomem_tenants SET status = 'active' WHERE id = $1", [tenantId]),
      /permission denied/
    );
    await gatewayPool!.query("SELECT id, deleted_at FROM exomem_users LIMIT 1");
    await assert.rejects(
      gatewayPool!.query("SELECT email FROM exomem_users LIMIT 1"),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("UPDATE exomem_users SET deleted_at = now()"),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT id, deleted_at FROM users LIMIT 1"),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT email FROM users LIMIT 1"),
      /permission denied/
    );
    await appPool!.query("SELECT original_email, proposed_email FROM exomem_email_changes LIMIT 1");
    await appPool!.query("SELECT observed_email FROM exomem_paddle_receipt_contacts LIMIT 1");
    await assert.rejects(
      gatewayPool!.query("SELECT * FROM exomem_email_changes LIMIT 1"),
      /permission denied/
    );
    await assert.rejects(
      gatewayPool!.query("SELECT * FROM exomem_paddle_receipt_contacts LIMIT 1"),
      /permission denied/
    );
    for (const column of ["password_hash", "username_digest"]) {
      await assert.rejects(
        gatewayPool!.query(`SELECT ${column} FROM exomem_marketplace_reviewer_credentials LIMIT 1`),
        /permission denied/
      );
    }
  });

  // add-exomem-service-notices D3: the gateway runs the notice lookup itself.
  it("runs the gateway's real notice lookup AS exomem_gateway, which can read the notices and change none", async () => {
    const notice = await ownerPool!.query<{ id: string }>(
      `INSERT INTO exomem_service_notices (kind, summary, starts_at, ends_at, announce_from)
       VALUES ('maintenance', 'Grant probe.', now() + interval '1 hour', now() + interval '2 hours', now() - interval '1 hour')
       RETURNING id`
    );
    await ownerPool!.query(
      "INSERT INTO exomem_service_notice_cells (notice_id, cell_id) VALUES ($1, $2)",
      [notice.rows[0]!.id, "bbbbbbbbbbbbbbbb"]
    );
    __setExomemSqlForTests(taggedSql(gatewayPool!));
    try {
      const open = await loadOpenServiceNotices();
      const found = open.find((candidate) => candidate.id === notice.rows[0]!.id);
      assert.deepEqual(found?.cellIds, ["bbbbbbbbbbbbbbbb"]);
    } finally {
      __setExomemSqlForTests(null);
    }
    for (const statement of [
      "UPDATE exomem_service_notices SET cancelled_at = now()",
      "DELETE FROM exomem_service_notices",
      "INSERT INTO exomem_service_notice_cells (notice_id, cell_id) VALUES (gen_random_uuid(), 'cccccccccccccccc')",
    ]) {
      await assert.rejects(gatewayPool!.query(statement), /permission denied/);
    }
    // The cell controller has no use for notices.
    await assert.rejects(
      cellctlPool!.query("SELECT 1 FROM exomem_service_notices"),
      /permission denied/
    );
    // The control plane declares them.
    await appPool!.query("UPDATE exomem_service_notices SET cancelled_at = now() WHERE id = $1", [
      notice.rows[0]!.id,
    ]);
  });

  // Security review finding 3: the gateway connects to Postgres directly
  // (never through PgBouncer) and runs findCloudOAuthAccessToken itself --
  // this proves the column-scoped OAuth grants the script gives
  // exomem_gateway are exactly enough to run that real query, and nothing
  // more. A generic client is admitted through the generic arm, which reads
  // the lane flag: without that grant every generic client's MCP call would
  // fail in production while superuser tests passed.
  for (const lineage of ["ordinary", "reviewer", "generic"] as const) {
    it(`lets exomem_gateway run findCloudOAuthAccessToken for a real ${lineage} lineage`, async () => {
      const reviewerPurpose = lineage === "reviewer";
      const clientDbId = randomUUID();
      const host = `gateway-oauth-${randomUUID()}.example.test`;
      if (lineage === "generic") {
        await ownerPool!.query(
          `INSERT INTO exomem_oauth_clients (
           id, client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name
         ) VALUES (
           $1, $2, 'generic', true, $3::jsonb, digest(convert_to($3::jsonb::text, 'utf8'), 'sha256'),
           'Gateway probe'
         )`,
          [clientDbId, randomUUID(), JSON.stringify(["http://127.0.0.1/callback"])]
        );
        await ownerPool!.query("UPDATE exomem_oauth_generic_client_lane SET enabled = true");
      } else {
        await ownerPool!.query(
          "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('claude', $1)",
          [host]
        );
        await ownerPool!.query(
          `INSERT INTO exomem_oauth_clients (
           id, client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
           metadata_document_digest, metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at,
           cimd_host, client_platform, oauth_client_config_sha256
         ) VALUES (
           $1, $2, 'cimd', true, $3::jsonb, digest(convert_to($3::jsonb::text, 'utf8'), 'sha256'),
           $4, now(), 3600, now() + interval '1 hour', $5, 'claude', $6
         )`,
          [
            clientDbId,
            `https://${host}/client.json`,
            JSON.stringify([`https://${host}/callback`]),
            randomBytes(32),
            host,
            randomBytes(32).toString("hex"),
          ]
        );
      }
      const tenantId = await newTenant(reviewerPurpose);
      const owner = await ownerPool!.query<{ owner_user_id: string }>(
        "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
        [tenantId]
      );
      await ownerPool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
        [cellId(lineage === "reviewer" ? "r" : lineage === "generic" ? "q" : "g"), tenantId]
      );
      let reviewerCredentialId: string | null = null;
      if (reviewerPurpose) {
        await ownerPool!.query(
          "INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state) VALUES ($1, 'complimentary', 'complimentary_active', 'active')",
          [tenantId]
        );
        const credential = await ownerPool!.query<{ id: string }>(
          `INSERT INTO exomem_marketplace_reviewer_credentials (
           provider, username_digest, password_hash, owner_user_id, tenant_id, fixture_version,
           fixture_payload_digest, created_by_principal_digest, expires_at, credential_kind
         ) VALUES ('anthropic', $1, '$argon2id$test', $2, $3, 'sample-v1', $4, $5,
                   now() + interval '1 day', 'cloud_provider_review') RETURNING id`,
          [randomBytes(32), owner.rows[0]!.owner_user_id, tenantId, "a".repeat(64), randomBytes(32)]
        );
        reviewerCredentialId = credential.rows[0]!.id;
      }
      const grant = await ownerPool!.query<{ id: string }>(
        `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes, reviewer_credential_id)
       VALUES ($1, $2, $3, $4, '{exomem.read,exomem.write}', $5) RETURNING id`,
        [owner.rows[0]!.owner_user_id, tenantId, clientDbId, CLOUD_RESOURCE, reviewerCredentialId]
      );
      const family = await ownerPool!.query<{ id: string }>(
        `INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at, reviewer_credential_id)
       VALUES ($1, $2, now() + interval '1 day', $3) RETURNING id`,
        [grant.rows[0]!.id, clientDbId, reviewerCredentialId]
      );
      const accessDigest = randomBytes(32);
      await ownerPool!.query(
        `INSERT INTO exomem_oauth_access_tokens (
         access_digest, grant_id, family_id, client_id, resource, scopes, expires_at, reviewer_credential_id
       ) VALUES ($1, $2, $3, $4, $5, '{exomem.read,exomem.write}', now() + interval '1 hour', $6)`,
        [
          accessDigest,
          grant.rows[0]!.id,
          family.rows[0]!.id,
          clientDbId,
          CLOUD_RESOURCE,
          reviewerCredentialId,
        ]
      );

      const previousReviewer = process.env.EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED;
      process.env.EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED = "true";
      __setExomemSqlForTests(taggedSql(gatewayPool!));
      try {
        const found = await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]);
        assert.ok(found, "exomem_gateway should be able to run the real lookup query");
        assert.equal(found!.tenantId, tenantId);
        assert.equal(found!.cellDesiredState, "running");
        assert.equal(found!.firstParty, false);
        // The gateway then records the app's use, twice as a busy app would.
        await recordCloudAppUse(found!.grantId);
        await recordCloudAppUse(found!.grantId);
        const recorded = await ownerPool!.query(
          "SELECT last_used_at FROM exomem_oauth_grant_usage WHERE grant_id = $1",
          [found!.grantId]
        );
        assert.equal(recorded.rowCount, 1);
        // A delegated upload names its login family instead of a token, through the same role.
        const login = { familyId: family.rows[0]!.id, grantId: grant.rows[0]!.id };
        assert.equal((await findCloudOAuthLogin(login, [CLOUD_RESOURCE]))?.tenantId, tenantId);
        if (reviewerPurpose) {
          await ownerPool!.query(
            "UPDATE exomem_entitlements SET source = 'paddle', provider_customer_ref = 'ctm_test', provider_environment = 'sandbox' WHERE tenant_id = $1",
            [tenantId]
          );
          assert.equal(await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]), null);
          assert.equal(await findCloudOAuthLogin(login, [CLOUD_RESOURCE]), null);
        }
      } finally {
        __setExomemSqlForTests(null);
        if (lineage === "generic") {
          await ownerPool!.query("UPDATE exomem_oauth_generic_client_lane SET enabled = false");
        }
        if (previousReviewer === undefined)
          delete process.env.EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED;
        else process.env.EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED = previousReviewer;
      }
    });
  }

  // Task 5.7: the shared tenant predicate reads factors_pending_since, so the gateway's own role
  // must be able to run both lookups with it; a missing column grant would refuse every token.
  it("lets exomem_gateway run the token and service-credential lookups, refused while the account is pending enrolment", async () => {
    const tenantId = await newTenant();
    const owner = await ownerPool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const userId = owner.rows[0]!.owner_user_id;
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cellId("d"), tenantId]
    );
    const client = await ownerPool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
    );
    const clientDbId = client.rows[0]!.id;
    const grant = await ownerPool!.query<{ id: string }>(
      `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
       VALUES ($1, $2, $3, $4, '{exomem.read,exomem.write}') RETURNING id`,
      [userId, tenantId, clientDbId, CLOUD_RESOURCE]
    );
    const family = await ownerPool!.query<{ id: string }>(
      "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day') RETURNING id",
      [grant.rows[0]!.id, clientDbId]
    );
    const accessDigest = randomBytes(32);
    await ownerPool!.query(
      `INSERT INTO exomem_oauth_access_tokens (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, '{exomem.read,exomem.write}', now() + interval '1 hour')`,
      [accessDigest, grant.rows[0]!.id, family.rows[0]!.id, clientDbId, CLOUD_RESOURCE]
    );
    const credentialDigest = randomBytes(32);
    await ownerPool!.query(
      `INSERT INTO exomem_cloud_service_credentials (tenant_id, principal, secret_digest, created_by_principal_digest)
       VALUES ($1, 'service:gateway-probe', $2, $3)`,
      [tenantId, credentialDigest, randomBytes(32)]
    );

    __setExomemSqlForTests(taggedSql(gatewayPool!));
    try {
      assert.equal(
        (await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]))?.tenantId,
        tenantId
      );
      assert.equal(
        (await findCloudServiceCredential(credentialDigest, CLOUD_RESOURCE))?.tenantId,
        tenantId
      );

      // The gateway's role reads the stored namespace in both lookups, and NULL stays NULL: a cell
      // that cellctl has not named is addressed by its original name, not by a name made up here.
      const lookups = async () => [
        (await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]))?.cellNamespace,
        (await findCloudServiceCredential(credentialDigest, CLOUD_RESOURCE))?.cellNamespace,
      ];
      assert.deepEqual(await lookups(), [null, null]);
      await ownerPool!.query("UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1", [
        cellId("d"),
        `evm-cell-${cellId("d")}`,
      ]);
      assert.deepEqual(await lookups(), [`evm-cell-${cellId("d")}`, `evm-cell-${cellId("d")}`]);

      await ownerPool!.query(
        "UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1",
        [tenantId]
      );
      assert.equal(await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]), null);
      assert.equal(await findCloudServiceCredential(credentialDigest, CLOUD_RESOURCE), null);

      // The first new factor clears pending enrolment (the flows suite proves that path).
      await ownerPool!.query(
        "UPDATE exomem_tenants SET factors_pending_since = NULL WHERE id = $1",
        [tenantId]
      );
      assert.equal(
        (await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]))?.tenantId,
        tenantId
      );
      assert.equal(
        (await findCloudServiceCredential(credentialDigest, CLOUD_RESOURCE))?.tenantId,
        tenantId
      );
    } finally {
      __setExomemSqlForTests(null);
    }
  });

  // D7 round item 1's last bullet, restated for evidence: no function or
  // procedure here needs an explicit EXECUTE grant. Every trigger/CHECK
  // function keeps Postgres's default PUBLIC EXECUTE, and pgcrypto's
  // digest()/gen_random_uuid() are PUBLIC-executable extension functions --
  // exomem_gateway (no schema-wide grant at all) can still call digest()
  // inside the query above without any grant naming it, which is the
  // sharpest proof available that no additional EXECUTE grant is needed.

  it("lets a table (and its sequence) created by substrate_owner after the fact inherit the same grants automatically", async () => {
    await ownerPool!.query(
      "CREATE TABLE later_migration_probe (id bigserial PRIMARY KEY, note text)"
    );
    try {
      const privileges = await tablePrivileges("substrate_app", ["later_migration_probe"]);
      assert.ok(privileges.later_migration_probe!.select);
      assert.ok(privileges.later_migration_probe!.insert);
      assert.ok(privileges.later_migration_probe!.update);
      assert.ok(privileges.later_migration_probe!.delete);

      // pg_get_serial_sequence already returns a suitably schema-qualified,
      // quoted name -- wrapping it in quote_ident() would double-quote the
      // whole dotted string as one identifier and break the lookup.
      const sequence = await ownerPool!.query<{ can_usage: boolean; can_select: boolean }>(
        `SELECT has_sequence_privilege('substrate_app', pg_get_serial_sequence('later_migration_probe', 'id'), 'USAGE') AS can_usage,
                has_sequence_privilege('substrate_app', pg_get_serial_sequence('later_migration_probe', 'id'), 'SELECT') AS can_select`
      );
      assert.ok(
        sequence.rows[0]!.can_usage,
        "substrate_app should have USAGE on a later-created sequence"
      );
      assert.ok(
        sequence.rows[0]!.can_select,
        "substrate_app should have SELECT on a later-created sequence"
      );

      const inserted = await appPool!.query<{ id: string }>(
        "INSERT INTO later_migration_probe (note) VALUES ('ok') RETURNING id"
      );
      assert.ok(
        inserted.rows[0]!.id,
        "the sequence-backed id must actually be usable by substrate_app"
      );
    } finally {
      await ownerPool!.query("DROP TABLE later_migration_probe");
    }
  });

  // D7 round item 3: at least one admission -> reconcile path run AS
  // substrate_app instead of a superuser -- proof the exact grant set above
  // (not a broader test-only connection) is what the real admission and
  // lifecycle code paths actually run under.
  it("runs admission and reconcile end to end AS substrate_app, not a superuser", async () => {
    // A generous slot count: earlier tests in this file leave their own
    // fixture cell rows around (they are not the object under test there),
    // so capacity here only needs to comfortably clear whatever they left,
    // not describe a real fleet size.
    await ownerPool!.query("DELETE FROM exomem_cloud_capacity");
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ($1, 1000, now())",
      [`node-${randomUUID()}`]
    );
    const tokenDigest = randomBytes(32);
    await ownerPool!.query(
      `INSERT INTO exomem_invites (
         token_digest, email_normalized, entitlement_source, entitlement_capabilities,
         entitlement_limits, created_by_principal_digest, expires_at
       ) VALUES ($1, $2, 'complimentary', '["capture","recall"]'::jsonb, '{}'::jsonb, $3, now() + interval '1 day')`,
      [tokenDigest, `cloud-grants-admission-${randomUUID()}@example.test`, randomBytes(32)]
    );

    async function interactiveAppTransaction<T>(
      callback: (tx: ExomemSql) => Promise<T>
    ): Promise<T> {
      const client = await appPool!.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const result = await callback(taggedSql(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    __setExomemSqlForTests(taggedSql(appPool!));
    __setExomemTransactionForTests(interactiveAppTransaction);
    try {
      const admitted = await redeemCloudInviteAtomic({
        tokenDigest,
        sessionDigest: randomBytes(32),
        csrfDigest: randomBytes(32),
        sessionExpiresAt: new Date(Date.now() + 3600_000),
      });
      assert.ok(admitted, "substrate_app's grants should be sufficient to run admission for real");
      assert.equal(admitted!.cellId.length, 16);

      const target = await reconcileCloudCellDesiredState(admitted!.tenantId);
      assert.equal(
        target,
        "running",
        "substrate_app's grants should be sufficient to run reconcile for real, on a complimentary tenant"
      );
    } finally {
      __setExomemSqlForTests(null);
      __setExomemTransactionForTests(null);
    }
  });

  it("changes no relation or column grant on a second application", async () => {
    const before1 = await aclSnapshot();
    const ownerUrl = roleUrl(databaseUrl!, "substrate_owner");
    await applyMigrations({ databaseUrl: ownerUrl });
    const after1 = await aclSnapshot();
    assert.deepEqual(after1, before1);
  });
  it("enforces C5 request/observation grants after inherited grants and reruns", async () => {
    const tenantId = await newTenant();
    const id = randomCloudCellId();
    await appPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const created = await appPool!.query(
      "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files, required_storage_gib) VALUES ($1, 'adopt', 12, 1, 16) RETURNING import_id",
      [id]
    );
    const importId = created.rows[0].import_id;
    await cellctlPool!.query(
      "UPDATE exomem_cloud_imports SET recipient = 'age1test', observed_state = 'key_ready' WHERE import_id = $1",
      [importId]
    );
    await appPool!.query(
      "UPDATE exomem_cloud_imports SET ciphertext_sha256 = $2, ciphertext_bytes = 128 WHERE import_id = $1",
      [importId, "a".repeat(64)]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET hold_kind = 'import' WHERE cell_id = $1",
      [id]
    );
    await assert.rejects(
      ownerPool!.query("DELETE FROM exomem_cloud_cells WHERE cell_id = $1", [id]),
      /foreign key/
    );

    // Simulate default table grants left by a migration before the runner applies its exceptions.
    await ownerPool!.query(
      "GRANT ALL ON exomem_cloud_imports, exomem_cloud_cells TO substrate_app, exomem_cellctl, exomem_gateway, PUBLIC"
    );
    await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET import_limits = '{}' WHERE cell_id = $1", [id]),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, import_limits) VALUES ($1, $2, '{}')",
        [randomCloudCellId(), tenantId]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      cellctlPool!.query("UPDATE exomem_cloud_cells SET import_limits = '[]' WHERE cell_id = $1", [
        id,
      ]),
      { code: "23514" }
    );
    const generation = (
      await appPool!.query("SELECT generation FROM exomem_cloud_cells WHERE cell_id = $1", [id])
    ).rows[0].generation;
    const published = await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET import_limits = '{}' WHERE cell_id = $1 RETURNING generation",
      [id]
    );
    assert.equal(published.rows[0].generation, generation);
    await cellctlPool!.query(
      "UPDATE exomem_cloud_imports SET staged_files = 1, staged_bytes = 12 WHERE import_id = $1",
      [importId]
    );
    // The deployed controller omits all new columns from its observation update.
    const observed = await cellctlPool!.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'importing', part_urls = '[]' WHERE import_id = $1 RETURNING required_storage_gib, staged_files, staged_bytes",
      [importId]
    );
    assert.deepEqual(observed.rows[0], {
      required_storage_gib: 16,
      staged_files: "1",
      staged_bytes: "12",
    });
    // C5 fixes these report columns; neither is writable by Substrate.
    for (const column of ["staged_files", "staged_bytes"]) {
      await assert.rejects(
        appPool!.query(
          `INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files, ${column}) VALUES ($1, 'adopt', 1, 1, 1)`,
          [id]
        ),
        { code: "42501" }
      );
      await assert.rejects(
        appPool!.query(`UPDATE exomem_cloud_imports SET ${column} = 1 WHERE import_id = $1`, [
          importId,
        ]),
        { code: "42501" }
      );
    }
    for (const client of [appPool!, cellctlPool!]) {
      await assert.rejects(
        client.query(
          "UPDATE exomem_cloud_imports SET required_storage_gib = 16 WHERE import_id = $1",
          [importId]
        ),
        { code: "42501" }
      );
    }
    const gatewayLimits = await ownerPool!.query(
      "SELECT has_column_privilege('exomem_gateway', 'exomem_cloud_cells', 'import_limits', 'SELECT, INSERT, UPDATE') AS allowed"
    );
    assert.equal(gatewayLimits.rows[0].allowed, false);
    // These are the new C5 columns; the gateway holds no column privilege on them.
    for (const column of ["required_storage_gib", "staged_files", "staged_bytes"]) {
      const grants = await ownerPool!.query(
        "SELECT has_column_privilege('exomem_gateway', 'exomem_cloud_imports', $1, 'SELECT, INSERT, UPDATE') AS allowed",
        [column]
      );
      assert.equal(grants.rows[0].allowed, false, column);
    }
    for (const client of [appPool!, cellctlPool!, gatewayPool!]) {
      await assert.rejects(
        client.query("DELETE FROM exomem_cloud_imports WHERE import_id = $1", [importId]),
        /permission denied/
      );
    }
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_imports SET recipient = 'replacement' WHERE import_id = $1",
        [importId]
      ),
      /permission denied/
    );
    await assert.rejects(
      appPool!.query(
        "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files, observed_state) VALUES ($1, 'adopt', 1, 1, 'done')",
        [id]
      ),
      /permission denied/
    );
    await assert.rejects(
      cellctlPool!.query(
        "UPDATE exomem_cloud_imports SET ciphertext_bytes = 129 WHERE import_id = $1",
        [importId]
      ),
      /permission denied/
    );
    await assert.rejects(
      cellctlPool!.query(
        "UPDATE exomem_cloud_imports SET requested_state = 'uploaded' WHERE import_id = $1",
        [importId]
      ),
      /permission denied/
    );
    await assert.rejects(
      cellctlPool!.query(
        "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files) VALUES ($1, 'adopt', 1, 1)",
        [id]
      ),
      /permission denied/
    );
    const lookup = await gatewayPool!.query(
      `SELECT cell.import_storage_binding_id, cell.import_serving_pod_uid, host(cell.import_serving_pod_ip),
              request.requested_state, request.observed_state, request.recipient_lookup_until
       FROM exomem_cloud_imports AS request
       JOIN exomem_cloud_cells AS cell ON cell.cell_id = request.cell_id
       WHERE request.import_id = $1 AND request.import_storage_binding_id = cell.import_storage_binding_id`,
      [importId]
    );
    assert.equal(lookup.rowCount, 0, "the legacy request has no verified binding");
    for (const column of ["recipient", "verified_recipient", "part_urls", "operation_grant"]) {
      const { rows } = await ownerPool!.query(
        "SELECT has_column_privilege('exomem_gateway', 'exomem_cloud_imports', $1, 'SELECT') AS allowed",
        [column]
      );
      assert.equal(rows[0].allowed, false, column);
    }
    // Only the executor enrols a cell, and by update: nobody inserts an enrolled cell.
    for (const role of [...CLOUD_ROLES, "exomem_executor"]) {
      for (const column of [
        "legacy_imports_fenced_at",
        "legacy_import_retirement_evidence_id",
        "import_storage_binding_id",
        "import_serving_pod_uid",
        "import_serving_pod_ip",
      ]) {
        const { rows } = await ownerPool!.query(
          `SELECT has_column_privilege($1, 'exomem_cloud_cells', $2, 'INSERT') AS can_insert,
                  has_column_privilege($1, 'exomem_cloud_cells', $2, 'UPDATE') AS can_update`,
          [role, column]
        );
        assert.deepEqual(
          rows[0],
          { can_insert: false, can_update: role === "exomem_executor" },
          `${role} ${column}`
        );
      }
    }
    await assert.rejects(
      gatewayPool!.query("UPDATE exomem_cloud_imports SET requested_state = 'cancelled'"),
      /permission denied/
    );
    await appPool!.query(
      'UPDATE exomem_cloud_imports SET part_etags = \'[{"part_number":1,"etag":"accepted"}]\', requested_state = \'uploaded\' WHERE import_id = $1',
      [importId]
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'cleanup_pending', error_code = 'IMPORT_FAILED', part_urls = NULL WHERE import_id = $1",
      [importId]
    );
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_imports SET observed_state = 'discarded' WHERE import_id = $1",
        [importId]
      ),
      /permission denied/
    );
    await assert.rejects(
      appPool!.query(
        "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files) VALUES ($1, 'adopt', 1, 1)",
        [id]
      ),
      { code: "23505" }
    );
    assert.deepEqual(
      (
        await appPool!.query(
          "SELECT observed_state, error_code FROM exomem_cloud_imports WHERE import_id = $1",
          [importId]
        )
      ).rows[0],
      { observed_state: "cleanup_pending", error_code: "IMPORT_FAILED" }
    );
    await cellctlPool!.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'failed' WHERE import_id = $1",
      [importId]
    );
    await appPool!.query(
      "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files) VALUES ($1, 'adopt', 1, 1)",
      [id]
    );
    assert.equal(
      (
        await appPool!.query(
          "SELECT observed_state FROM exomem_cloud_imports WHERE import_id = $1",
          [importId]
        )
      ).rows[0].observed_state,
      "failed"
    );
  });

  // Migration 0123: the gateway builds a cell's hostname from this column, so any writer but
  // cellctl, a name for another cell, or a name that changes after it is stored would send a
  // tenant's traffic to the wrong namespace.
  it("lets only cellctl write a cell's stored namespace, once, and only one of that cell's two names", async () => {
    const id = randomCloudCellId();
    await appPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, await newTenant()]
    );
    for (const role of [...CLOUD_ROLES, WRITER_EXECUTOR_ROLE]) {
      const { rows } = await ownerPool!.query(
        `SELECT has_column_privilege($1, 'exomem_cloud_cells', 'namespace', 'INSERT') AS can_insert,
                has_column_privilege($1, 'exomem_cloud_cells', 'namespace', 'UPDATE') AS can_update`,
        [role]
      );
      assert.deepEqual(rows[0], { can_insert: false, can_update: role === "exomem_cellctl" }, role);
    }
    // The gateway reads the name to address the cell, and Substrate's own lookups read it too.
    for (const role of CLOUD_ROLES) {
      const { rows } = await ownerPool!.query(
        "SELECT has_column_privilege($1, 'exomem_cloud_cells', 'namespace', 'SELECT') AS can_select",
        [role]
      );
      assert.equal(rows[0].can_select, true, role);
    }
    await assert.rejects(
      appPool!.query("UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1", [
        id,
        `evm-cell-${id}`,
      ]),
      { code: "42501" }
    );
    await assert.rejects(
      appPool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, namespace) VALUES ($1, $2, $3)",
        [randomCloudCellId(), await newTenant(), "exo-cell-aaaaaaaaaaaaaaaa"]
      ),
      { code: "42501" }
    );
    await assert.rejects(
      gatewayPool!.query("UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1", [
        id,
        `evm-cell-${id}`,
      ]),
      { code: "42501" }
    );

    // A name for another cell, a third prefix and an empty name never land, so a stored value is
    // always one of this cell's own two names.
    const other = randomCloudCellId();
    for (const wrong of [`exo-cell-${other}`, `evm-cell-${other}`, `xyz-cell-${id}`, ""]) {
      await assert.rejects(
        cellctlPool!.query("UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1", [
          id,
          wrong,
        ]),
        { code: "23514" },
        wrong
      );
    }
    // Each of the cell's own two names is accepted on a cell with none stored, and the write is no
    // desired-state change, so it never bumps the generation or wakes the controller.
    const second = randomCloudCellId();
    await appPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [second, await newTenant()]
    );
    for (const [cell, name] of [
      [id, `evm-cell-${id}`],
      [second, `exo-cell-${second}`],
    ]) {
      const before = (
        await appPool!.query("SELECT generation FROM exomem_cloud_cells WHERE cell_id = $1", [cell])
      ).rows[0].generation;
      const written = await cellctlPool!.query(
        "UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1 RETURNING namespace, generation",
        [cell, name]
      );
      assert.deepEqual(written.rows[0], { namespace: name, generation: before });
    }

    // A cell never moves between namespaces, so a stored name is write-once for every role: the
    // trigger refuses another of the cell's own names, which the CHECK alone would admit, and a
    // cleared name. Writing the same name again stays allowed.
    for (const pool of [cellctlPool!, ownerPool!]) {
      for (const replacement of [`exo-cell-${id}`, null]) {
        await assert.rejects(
          pool.query("UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1", [
            id,
            replacement,
          ]),
          { code: "P0001", message: /write-once/ },
          `${replacement}`
        );
      }
    }
    const again = await cellctlPool!.query(
      "UPDATE exomem_cloud_cells SET namespace = $2 WHERE cell_id = $1 RETURNING namespace",
      [id, `evm-cell-${id}`]
    );
    assert.equal(again.rows[0].namespace, `evm-cell-${id}`);
  });

  it("allows only the executor to clear retired import recipients in bounded batches", async () => {
    const tenantId = await newTenant();
    const id = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    await ownerPool!.query(
      `INSERT INTO exomem_cloud_imports
         (cell_id, kind, declared_bytes, declared_files, observed_state, recipient)
       SELECT $1, 'adopt', 1, 1, 'done', 'age1history' FROM generate_series(1, 101)`,
      [id]
    );
    const historyQuery = `SELECT to_jsonb(request) - 'recipient' AS record
      FROM exomem_cloud_imports AS request WHERE cell_id = $1 ORDER BY import_id`;
    const history = (await ownerPool!.query(historyQuery, [id])).rows;

    const clear = "SELECT exomem_clear_retired_import_recipients($1) AS cleared";
    for (const connection of [appPool!, cellctlPool!, gatewayPool!]) {
      await assert.rejects(connection.query(clear, [id]), { code: "42501" });
    }
    assert.equal((await executorPool!.query(clear, [id])).rows[0].cleared, 0);
    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET legacy_imports_fenced_at = now() WHERE cell_id = $1",
      [id]
    );
    const record =
      "UPDATE exomem_cloud_cells SET legacy_import_retirement_evidence_id = $2 WHERE cell_id = $1";
    const evidence = randomUUID();
    await ownerPool!.query(record, [id, evidence]);
    await assert.rejects(ownerPool!.query(record, [id, randomUUID()]), { code: "23514" });

    const guardPaths = await ownerPool!.query(
      `SELECT proconfig FROM pg_proc
       WHERE oid IN ('exomem_cloud_import_authority_guard()'::regprocedure,
                     'exomem_cloud_import_enrolment_guard()'::regprocedure)`
    );
    assert.deepEqual(guardPaths.rows, [
      { proconfig: [`search_path=pg_catalog, ${schema}, pg_temp`] },
      { proconfig: [`search_path=pg_catalog, ${schema}, pg_temp`] },
    ]);

    assert.equal((await executorPool!.query(clear, [id])).rows[0].cleared, 100);
    assert.equal((await executorPool!.query(clear, [id])).rows[0].cleared, 1);
    assert.equal((await executorPool!.query(clear, [id])).rows[0].cleared, 0);
    assert.deepEqual((await ownerPool!.query(historyQuery, [id])).rows, history);
    assert.equal(
      (
        await ownerPool!.query(
          "SELECT count(recipient)::int AS remaining FROM exomem_cloud_imports WHERE cell_id = $1",
          [id]
        )
      ).rows[0].remaining,
      0
    );
  });

  // C6: Substrate writes the request columns, cellctl the observation
  // columns, and the gateway has no privilege at all; cellctl alone writes the
  // C1 disk-use columns. Checked against every column, after a blanket grant
  // and a rerun, so a column added later without a grant decision shows up.
  it("holds each role to exactly its C6 columns, and gives the gateway nothing on C6", async () => {
    await ownerPool!.query(
      "GRANT ALL ON exomem_cloud_exports, exomem_cloud_cells TO substrate_app, exomem_cellctl, exomem_gateway, PUBLIC"
    );
    await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });

    async function columnPrivileges(role: string, table: string, privilege: string) {
      const { rows } = await ownerPool!.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = $2
           AND has_column_privilege($1, quote_ident($2), column_name, $3)
         ORDER BY column_name`,
        [role, table, privilege]
      );
      return rows.map((row) => row.column_name);
    }
    const allColumns = (
      await ownerPool!.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'exomem_cloud_exports'
         ORDER BY column_name`
      )
    ).rows.map((row) => row.column_name);

    assert.deepEqual(
      await columnPrivileges("substrate_app", "exomem_cloud_exports", "SELECT"),
      allColumns
    );
    assert.deepEqual(await columnPrivileges("substrate_app", "exomem_cloud_exports", "INSERT"), [
      "cell_id",
      "export_id",
      "link_requested_at",
      "operation_grant",
      "recipient",
      "requested_state",
    ]);
    assert.deepEqual(await columnPrivileges("substrate_app", "exomem_cloud_exports", "UPDATE"), [
      "link_requested_at",
      "requested_state",
    ]);
    assert.deepEqual(
      await columnPrivileges("exomem_cellctl", "exomem_cloud_exports", "SELECT"),
      allColumns
    );
    assert.deepEqual(
      await columnPrivileges("exomem_cellctl", "exomem_cloud_exports", "INSERT"),
      []
    );
    assert.deepEqual(await columnPrivileges("exomem_cellctl", "exomem_cloud_exports", "UPDATE"), [
      "archive_bytes",
      "archive_sha256",
      "archive_version_id",
      "download_url",
      "download_url_expires_at",
      "error_code",
      "expires_at",
      "link_issued_at",
      "observed_state",
      "packing_report",
      "ready_at",
      "upload_id",
    ]);
    for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
      assert.deepEqual(
        await columnPrivileges("exomem_gateway", "exomem_cloud_exports", privilege),
        []
      );
    }
    for (const role of CLOUD_ROLES) {
      const { rows } = await ownerPool!.query<{ can_delete: boolean }>(
        "SELECT has_table_privilege($1, 'exomem_cloud_exports', 'DELETE') AS can_delete",
        [role]
      );
      assert.equal(rows[0]!.can_delete, false, `${role} must not delete export rows`);
      for (const privilege of ["INSERT", "UPDATE"]) {
        const cellColumns = await columnPrivileges(role, "exomem_cloud_cells", privilege);
        assert.ok(
          !cellColumns.includes("encrypted_exports_enrolled_at"),
          `${role} must not enroll a cell`
        );
      }
    }

    // Migration 0066's whole-volume figures and migration 0096's vault and media figures.
    const usage = [
      "filesystem_bytes",
      "media_allowance_bytes",
      "media_usage_observed_at",
      "media_used_bytes",
      "usage_observed_at",
      "used_bytes",
      "vault_used_bytes",
    ];
    const cellctlUpdates = await columnPrivileges("exomem_cellctl", "exomem_cloud_cells", "UPDATE");
    assert.deepEqual(
      cellctlUpdates.filter((column) => usage.includes(column)),
      usage
    );
    const appUpdates = await columnPrivileges("substrate_app", "exomem_cloud_cells", "UPDATE");
    assert.deepEqual(
      appUpdates.filter((column) => usage.includes(column)),
      []
    );
    const gatewayReads = await columnPrivileges("exomem_gateway", "exomem_cloud_cells", "SELECT");
    assert.deepEqual(
      gatewayReads.filter((column) => usage.includes(column)),
      []
    );
    const gatewayUpdates = await columnPrivileges("exomem_gateway", "exomem_cloud_cells", "UPDATE");
    assert.deepEqual(
      gatewayUpdates.filter((column) => usage.includes(column)),
      []
    );
    // Home reads the figures as the application role.
    const appReads = await columnPrivileges("substrate_app", "exomem_cloud_cells", "SELECT");
    assert.deepEqual(
      appReads.filter((column) => usage.includes(column)),
      usage
    );
  });

  // contain-cloud-controller-compromise D4: cellctl relays the signed grant to the Job and must not
  // be able to plant one. substrate_app alone writes the column, checked after a blanket grant and a
  // rerun, as the C5 and C6 suites above check their own columns.
  it("lets substrate_app write the operation grant and cellctl only read it, on exports and imports", async () => {
    await ownerPool!.query(
      "GRANT ALL ON exomem_cloud_imports, exomem_cloud_exports TO substrate_app, exomem_cellctl, exomem_gateway, PUBLIC"
    );
    await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });

    const can = async (role: string, table: string, privilege: string) =>
      (
        await ownerPool!.query<{ allowed: boolean }>(
          "SELECT has_column_privilege($1, $2, 'operation_grant', $3) AS allowed",
          [role, table, privilege]
        )
      ).rows[0]!.allowed;
    for (const table of ["exomem_cloud_exports", "exomem_cloud_imports"]) {
      assert.equal(await can("exomem_cellctl", table, "SELECT"), true, `cellctl reads ${table}`);
      for (const privilege of ["INSERT", "UPDATE"]) {
        assert.equal(
          await can("exomem_cellctl", table, privilege),
          false,
          `cellctl ${privilege} ${table}`
        );
      }
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        assert.equal(
          await can("exomem_gateway", table, privilege),
          false,
          `gateway ${privilege} ${table}`
        );
      }
    }
    // substrate_app signs an export once, at creation, and an import once, at completion.
    assert.deepEqual(
      [
        await can("substrate_app", "exomem_cloud_exports", "INSERT"),
        await can("substrate_app", "exomem_cloud_exports", "UPDATE"),
      ],
      [true, false]
    );
    assert.deepEqual(
      [
        await can("substrate_app", "exomem_cloud_imports", "INSERT"),
        await can("substrate_app", "exomem_cloud_imports", "UPDATE"),
      ],
      [false, true]
    );

    // The same, through statements as each role.
    const tenantId = await newTenant();
    const id = randomCloudCellId();
    await appPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const exported = await appPool!.query(
      "INSERT INTO exomem_cloud_exports (cell_id, operation_grant) VALUES ($1, 'signed-by-substrate') RETURNING export_id",
      [id]
    );
    const exportId = exported.rows[0].export_id;
    const imported = await appPool!.query(
      "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files) VALUES ($1, 'adopt', 1, 1) RETURNING import_id",
      [id]
    );
    const importId = imported.rows[0].import_id;
    await appPool!.query(
      "UPDATE exomem_cloud_imports SET operation_grant = 'signed-by-substrate' WHERE import_id = $1",
      [importId]
    );
    for (const [table, key, value] of [
      ["exomem_cloud_exports", "export_id", exportId],
      ["exomem_cloud_imports", "import_id", importId],
    ]) {
      const read = await cellctlPool!.query(
        `SELECT operation_grant FROM ${table} WHERE ${key} = $1`,
        [value]
      );
      assert.equal(read.rows[0].operation_grant, "signed-by-substrate");
      await assert.rejects(
        cellctlPool!.query(
          `UPDATE ${table} SET operation_grant = 'planted-by-cellctl' WHERE ${key} = $1`,
          [value]
        ),
        { code: "42501" }
      );
      await assert.rejects(gatewayPool!.query(`SELECT operation_grant FROM ${table}`), {
        code: "42501",
      });
    }
    await assert.rejects(
      cellctlPool!.query(
        "INSERT INTO exomem_cloud_exports (cell_id, operation_grant) VALUES ($1, 'planted-by-cellctl')",
        [id]
      ),
      { code: "42501" }
    );
    // Substrate cannot rewrite an export's grant either: it signs an export once.
    await assert.rejects(
      appPool!.query(
        "UPDATE exomem_cloud_exports SET operation_grant = 'rewritten' WHERE export_id = $1",
        [exportId]
      ),
      { code: "42501" }
    );
  });

  it("lets only the operator confirm the stored backup and destination, without issuing execution authority", async () => {
    const tenantId = await newTenant();
    const cell = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cell, tenantId]
    );
    const source = {
      endpoint: "https://backup.example.test",
      bucket: "tenant-backups",
      generation: "legacy",
      snapshot_id: "a".repeat(64),
    };
    const destination = {
      namespace_uid: randomUUID(),
      claim_uid: randomUUID(),
      volume_uid: randomUUID(),
      csi_driver: "storage.example.test",
      csi_volume_handle: "volume-1",
    };
    const savedAdminToken = process.env.EXOMEM_ADMIN_TOKEN;
    const savedDeployToken = process.env.EXOMEM_DEPLOY_TOKEN;
    const adminToken = generateExternalToken();
    const deployToken = generateExternalToken();
    process.env.EXOMEM_ADMIN_TOKEN = adminToken;
    process.env.EXOMEM_DEPLOY_TOKEN = deployToken;
    const submit = (body: object, bearer = adminToken) =>
      postCloudRestore(
        new Request("https://app.example.test/api/exomem/admin/cloud-restores", {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      );
    const client = await appPool!.connect();
    const sql = taggedSql(client);
    const appTransaction = async <T>(work: (tx: ExomemSql) => Promise<T>): Promise<T> => {
      await client.query("BEGIN");
      try {
        const result = await work(sql);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    };
    __setExomemSqlForTests(sql);
    __setExomemTransactionForTests(appTransaction);
    try {
      assert.equal(
        (await submit({ action: "preview", cell_id: cell, source, destination }, deployToken))
          .status,
        401
      );
      const request = await submit({ action: "preview", cell_id: cell, source, destination });
      assert.equal(request.status, 200);
      const { restore: preview } = await request.json();
      assert.equal(preview.tenant_id, tenantId);
      assert.deepEqual(preview.source, source);
      assert.deepEqual(preview.destination, destination);
      assert.equal(preview.confirmed_at, null);
      assert.equal(preview.provenance, "operator_attested");

      await assert.rejects(
        appPool!.query("UPDATE exomem_cloud_restore_requests SET source = '{}' WHERE id = $1", [
          preview.id,
        ]),
        { code: "42501" }
      );
      await assert.rejects(cellctlPool!.query("SELECT id FROM exomem_cloud_restore_requests"), {
        code: "42501",
      });
      await assert.rejects(gatewayPool!.query("SELECT id FROM exomem_cloud_restore_requests"), {
        code: "42501",
      });
      const confirm = { action: "confirm", id: preview.id };
      const wrongDestination = await submit({
        ...confirm,
        destination: { ...destination, csi_volume_handle: "volume-2" },
      });
      assert.equal(wrongDestination.status, 400);
      const otherAdminToken = generateExternalToken();
      process.env.EXOMEM_ADMIN_TOKEN = otherAdminToken;
      assert.equal((await submit(confirm, otherAdminToken)).status, 409);
      process.env.EXOMEM_ADMIN_TOKEN = adminToken;

      const accepted = await submit(confirm);
      assert.equal(accepted.status, 200);
      const { restore } = await accepted.json();
      assert.ok(restore.confirmed_at);
      assert.deepEqual(restore.source, source);
      assert.deepEqual(restore.destination, destination);
      assert.equal(restore.execution, "awaiting_verification");
      assert.equal(restore.operation_grant, undefined);
      const replay = await submit(confirm);
      assert.deepEqual((await replay.json()).restore, restore);

      const conflict = await submit({ action: "preview", cell_id: cell, source, destination });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).error.code, "RESTORE_REQUEST_PENDING");
      const elapsed = await ownerPool!.query<{ confirmed_at: Date; preview_expires_at: Date }>(
        `UPDATE exomem_cloud_restore_requests
         SET confirmed_at = now() - interval '3 minutes', preview_expires_at = now() - interval '1 second'
         WHERE id = $1 RETURNING confirmed_at, preview_expires_at`,
        [preview.id]
      );
      const expiredReplay = await submit(confirm);
      const { restore: retired } = await expiredReplay.json();
      assert.equal(retired.execution, "expired");
      assert.equal(retired.confirmed_at, elapsed.rows[0]!.confirmed_at.toISOString());
      assert.equal(retired.preview_expires_at, elapsed.rows[0]!.preview_expires_at.toISOString());

      const next = await submit({ action: "preview", cell_id: cell, source, destination });
      const { restore: expired } = await next.json();
      await ownerPool!.query(
        "UPDATE exomem_cloud_restore_requests SET preview_expires_at = now() - interval '1 second' WHERE id = $1",
        [expired.id]
      );
      assert.equal((await submit({ action: "confirm", id: expired.id })).status, 409);

      const stale = await submit({ action: "preview", cell_id: cell, source, destination });
      const { restore: staleTarget } = await stale.json();
      await ownerPool!.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1",
        [cell]
      );
      assert.equal((await submit({ action: "confirm", id: staleTarget.id })).status, 409);

      await assert.rejects(cellctlPool!.query("SELECT exomem_prune_restore_previews()"), {
        code: "42501",
      });
      const pruned = await appPool!.query<{ pruned: number }>(
        "SELECT exomem_prune_restore_previews() AS pruned"
      );
      assert.equal(pruned.rows[0]!.pruned, 1);
      const remaining = await appPool!.query<{ id: string }>(
        "SELECT id FROM exomem_cloud_restore_requests WHERE cell_id = $1 ORDER BY id",
        [cell]
      );
      assert.deepEqual(
        remaining.rows.map((row) => row.id),
        [preview.id, staleTarget.id].sort()
      );

      const executor = new Pool({ connectionString: roleUrl(databaseUrl!, WRITER_EXECUTOR_ROLE) });
      try {
        const fresh = async () => {
          const created = await submit({ action: "preview", cell_id: cell, source, destination });
          assert.equal(created.status, 200);
          return (await created.json()).restore.id as string;
        };
        const binding = await bindingOf(cell);
        const open = (id: string, writer: string, manual = true) =>
          executor.query(
            `INSERT INTO exomem_cloud_writer_fences
             (writer_id, attempt_id, cell_id, operation, manual_restore, storage_binding_id, permit_until)
           VALUES ($1, $2, $3, 'restore', $4, $5, now() + interval '1 minute') RETURNING writer_id`,
            [writer, id, cell, manual, binding]
          );
        const bind = (id: string) =>
          executor.query(
            `UPDATE exomem_cloud_writer_fences SET worker_pod_uid = $2, worker_account_uid = $3
           WHERE writer_id = $1`,
            [id, randomUUID(), randomUUID()]
          );
        const consume = (id: string) =>
          executor.query(
            `UPDATE exomem_cloud_writer_fences
           SET grant_id = $2, grant_process_nonce = gen_random_uuid(), grant_receipt = 'fixture-receipt'
           WHERE writer_id = $1 RETURNING grant_id`,
            [id, randomUUID()]
          );
        const beforeGrant = await fresh();
        const cancelledWriter = randomUUID();
        assert.equal((await open(beforeGrant, cancelledWriter)).rowCount, 0);
        assert.equal((await open(beforeGrant, cancelledWriter, false)).rowCount, 0);
        assert.equal((await submit({ action: "confirm", id: beforeGrant })).status, 200);
        assert.equal((await open(beforeGrant, cancelledWriter)).rowCount, 1);
        await bind(cancelledWriter);
        const cancelTransaction = await appPool!.connect();
        try {
          await cancelTransaction.query("BEGIN");
          await cancelTransaction.query(
            "UPDATE exomem_cloud_restore_requests SET cancelled_at = clock_timestamp() WHERE id = $1",
            [beforeGrant]
          );
          await assert.rejects(consume(cancelledWriter), { code: "55P03" });
          await cancelTransaction.query("COMMIT");
        } finally {
          await cancelTransaction.query("ROLLBACK");
          cancelTransaction.release();
        }
        const cancelled = await submit({ action: "cancel", id: beforeGrant });
        assert.equal(cancelled.status, 200);
        assert.equal((await cancelled.json()).restore.execution, "cancelled");
        assert.equal((await consume(cancelledWriter)).rowCount, 0);
        assert.equal((await submit({ action: "confirm", id: beforeGrant })).status, 409);
        await executor.query(
          `UPDATE exomem_cloud_writer_fences SET unmount_evidence_id = $2, closed_at = clock_timestamp()
           WHERE writer_id = $1`,
          [cancelledWriter, randomUUID()]
        );
        const afterGrant = await fresh();
        const issuedWriter = randomUUID();
        assert.equal((await submit({ action: "confirm", id: afterGrant })).status, 200);
        assert.equal((await open(afterGrant, issuedWriter)).rowCount, 1);
        await bind(issuedWriter);
        const consuming = await executor.connect();
        let pendingCancel: ReturnType<typeof submit> | undefined;
        try {
          const waiting = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
            .rows[0]!.pid;
          const holder = (await consuming.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
            .rows[0]!.pid;
          await consuming.query("BEGIN");
          const granted = await consuming.query(
            `UPDATE exomem_cloud_writer_fences
             SET grant_id = $2, grant_process_nonce = gen_random_uuid(), grant_receipt = 'fixture-receipt'
             WHERE writer_id = $1 RETURNING grant_id`,
            [issuedWriter, randomUUID()]
          );
          assert.equal(granted.rowCount, 1);
          pendingCancel = submit({ action: "cancel", id: afterGrant });
          let waitingForGrant = false;
          for (let check = 0; check < 20 && !waitingForGrant; check += 1) {
            const lock = await ownerPool!.query<{ waiting: boolean }>(
              "SELECT $2 = ANY(pg_blocking_pids($1)) AS waiting",
              [waiting, holder]
            );
            waitingForGrant = lock.rows[0]!.waiting;
            if (!waitingForGrant) await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.equal(waitingForGrant, true);
          await consuming.query("COMMIT");
          const refusalAfterCommit = await pendingCancel;
          assert.equal(refusalAfterCommit.status, 409);
          assert.equal((await refusalAfterCommit.json()).error.code, "RESTORE_PERMISSION_ISSUED");
          await assert.rejects(
            executor.query(
              `UPDATE exomem_cloud_writer_fences SET grant_process_nonce = $2 WHERE writer_id = $1`,
              [issuedWriter, randomUUID()]
            ),
            { code: "23514" }
          );
        } finally {
          await consuming.query("ROLLBACK");
          consuming.release();
          await pendingCancel;
        }
        const replacement = randomUUID();
        const reserve = `UPDATE exomem_cloud_writer_fences
          SET unmount_evidence_id = $2, closed_at = clock_timestamp(), replacement_writer_id = $3
          WHERE writer_id = $1`;
        await assert.rejects(executor.query(reserve, [issuedWriter, randomUUID(), replacement]), {
          code: "23503",
        });
        const reserveSuccessor = `INSERT INTO exomem_cloud_writer_fences
          (writer_id, attempt_id, previous_writer_id, cell_id, operation, manual_restore, storage_binding_id, permit_until)
          VALUES ($1, $2, $3, $4, 'restore', true, $5, now() + interval '1 minute')`;
        const rotate = await executor.connect();
        try {
          await rotate.query("BEGIN");
          await rotate.query(reserve, [issuedWriter, randomUUID(), replacement]);
          assert.equal(
            (
              await rotate.query(reserveSuccessor, [
                replacement,
                afterGrant,
                issuedWriter,
                cell,
                binding,
              ])
            ).rowCount,
            1
          );
          await rotate.query("COMMIT");
        } finally {
          await rotate.query("ROLLBACK");
          rotate.release();
        }
        const refused = await submit({ action: "cancel", id: afterGrant });
        assert.equal(refused.status, 409);
        assert.equal((await refused.json()).error.code, "RESTORE_PERMISSION_ISSUED");

        await ownerPool!.query(
          `UPDATE exomem_cloud_restore_requests SET confirmed_at = now() - interval '3 minutes',
            preview_expires_at = now() - interval '1 minute' WHERE id = $1`,
          [afterGrant]
        );
        const stillActive = await submit({ action: "preview", cell_id: cell, source, destination });
        assert.equal(stillActive.status, 409);
        assert.equal((await stillActive.json()).error.code, "RESTORE_REQUEST_PENDING");

        const undo = randomUUID();
        const undoRotation = await executor.connect();
        try {
          await undoRotation.query("BEGIN");
          await undoRotation.query(reserve, [replacement, randomUUID(), undo]);
          assert.equal(
            (
              await undoRotation.query(reserveSuccessor, [
                undo,
                afterGrant,
                replacement,
                cell,
                binding,
              ])
            ).rowCount,
            0
          );
          const preparedUndo = await undoRotation.query(
            `INSERT INTO exomem_cloud_writer_fences
             (writer_id, attempt_id, previous_writer_id, cell_id, operation, manual_restore,
              storage_binding_id, permit_until, undo_evidence_id)
             VALUES ($1, $2, $3, $4, 'restore_undo', true, $5, now() + interval '1 minute', $6)`,
            [undo, afterGrant, replacement, cell, binding, randomUUID()]
          );
          assert.equal(preparedUndo.rowCount, 1);
          await undoRotation.query("COMMIT");
        } finally {
          await undoRotation.query("ROLLBACK");
          undoRotation.release();
        }
        await bind(undo);
        assert.equal((await consume(undo)).rowCount, 1);
        await executor.query(
          `UPDATE exomem_cloud_writer_fences SET unmount_evidence_id = $2, closed_at = clock_timestamp()
           WHERE writer_id = $1`,
          [undo, randomUUID()]
        );
        const afterFinalClose = await executor.query(reserveSuccessor, [
          randomUUID(),
          afterGrant,
          undo,
          cell,
          binding,
        ]);
        assert.equal(afterFinalClose.rowCount, 0);
        await fresh();
        const historical = await submit({ action: "cancel", id: afterGrant });
        assert.equal(historical.status, 409);
        assert.equal((await historical.json()).error.code, "RESTORE_PERMISSION_ISSUED");
      } finally {
        await executor.end();
      }
    } finally {
      __setExomemSqlForTests(null);
      __setExomemTransactionForTests(null);
      client.release();
      if (savedAdminToken === undefined) delete process.env.EXOMEM_ADMIN_TOKEN;
      else process.env.EXOMEM_ADMIN_TOKEN = savedAdminToken;
      if (savedDeployToken === undefined) delete process.env.EXOMEM_DEPLOY_TOKEN;
      else process.env.EXOMEM_DEPLOY_TOKEN = savedDeployToken;
    }
  });

  it("signs a restore permission only for the exact worker the journal holds, and not after cancellation, consumption or expiry", async () => {
    const source = {
      endpoint: "https://backup.example.test",
      bucket: "tenant-backups",
      generation: 3,
      snapshot_id: "b".repeat(64),
    };
    const destination = {
      namespace_uid: randomUUID(),
      claim_uid: randomUUID(),
      volume_uid: randomUUID().toUpperCase(),
      csi_driver: "storage.example.test",
      csi_volume_handle: "volume-2",
    };
    const grantKey = generateKeyPairSync("ed25519");
    const executorSecret = randomBytes(32).toString("base64url");
    const env = {
      EXOMEM_CLOUD_GRANT_SIGNING_KEY: grantKey.privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
      EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET: executorSecret,
    };
    const savedAdminToken = process.env.EXOMEM_ADMIN_TOKEN;
    const adminToken = generateExternalToken();
    process.env.EXOMEM_ADMIN_TOKEN = adminToken;
    const submit = (body: object) =>
      postCloudRestore(
        new Request("https://app.example.test/api/exomem/admin/cloud-restores", {
          method: "POST",
          headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      );
    const client = await appPool!.connect();
    const sql = taggedSql(client);
    __setExomemSqlForTests(sql);
    __setExomemTransactionForTests(async <T>(work: (tx: ExomemSql) => Promise<T>): Promise<T> => {
      await client.query("BEGIN");
      try {
        const result = await work(sql);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });
    const executor = new Pool({ connectionString: roleUrl(databaseUrl!, WRITER_EXECUTOR_ROLE) });
    try {
      // Each scenario gets its own tenant and cell: a tenant has one active cell and a cell one open restore.
      // A provider volume has one current binding, so each scenario confirms its own volume.
      const freshDestination = (): typeof destination => ({
        ...destination,
        namespace_uid: randomUUID(),
        claim_uid: randomUUID(),
        volume_uid: randomUUID().toUpperCase(),
        csi_volume_handle: `volume-${randomUUID()}`,
      });
      const confirmed = async (
        restoreSource: object = source,
        restoreDestination: typeof destination = freshDestination()
      ) => {
        const tenantId = await newTenant();
        const cell = randomCloudCellId();
        await ownerPool!.query(
          "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
          [cell, tenantId]
        );
        const preview = await submit({
          action: "preview",
          cell_id: cell,
          source: restoreSource,
          destination: restoreDestination,
        });
        assert.equal(preview.status, 200);
        const id = (await preview.json()).restore.id as string;
        assert.equal((await submit({ action: "confirm", id })).status, 200);
        return { tenantId, cell, id, destination: restoreDestination };
      };
      type Confirmed = Awaited<ReturnType<typeof confirmed>>;
      // The cell's current binding is the confirmed destination volume, as the executor records it.
      const destinationBinding = async (cell: string, confirmedDestination: typeof destination) => {
        const id = randomUUID();
        await ownerPool!.query(
          `INSERT INTO exomem_cloud_storage_bindings
             (storage_binding_id, cell_id, provider, csi_volume_handle, namespace_uid, claim_uid, volume_uid)
           VALUES ($1, $2, 'hetzner', $3, $4, $5, $6)`,
          [
            id,
            cell,
            confirmedDestination.csi_volume_handle,
            confirmedDestination.namespace_uid,
            confirmedDestination.claim_uid,
            confirmedDestination.volume_uid.toLowerCase(),
          ]
        );
        return id;
      };
      const admitted = async (
        { cell, id: attempt, destination: confirmedDestination }: Confirmed,
        permitSeconds = 60,
        bindingFor: (
          cell: string,
          confirmedDestination: typeof destination
        ) => Promise<string> = destinationBinding
      ) => {
        const fence = {
          writer: randomUUID(),
          pod: randomUUID(),
          account: randomUUID(),
          binding: await bindingFor(cell, confirmedDestination),
        };
        const { rows } = await executor.query<{ fence_generation: string }>(
          `INSERT INTO exomem_cloud_writer_fences
             (writer_id, attempt_id, cell_id, operation, manual_restore, storage_binding_id, permit_until)
           VALUES ($1, $2, $3, 'restore', true, $4, now() + $5 * interval '1 second')
           RETURNING fence_generation`,
          [fence.writer, attempt, cell, fence.binding, permitSeconds]
        );
        await executor.query(
          `UPDATE exomem_cloud_writer_fences SET worker_pod_uid = $2, worker_account_uid = $3
           WHERE writer_id = $1`,
          [fence.writer, fence.pod, fence.account]
        );
        return { ...fence, generation: Number(rows[0]!.fence_generation) };
      };
      const evidence = { physical_device_id: "device-fixture" };
      const requestFor = (
        { cell, id }: Confirmed,
        fence: Awaited<ReturnType<typeof admitted>>
      ) => ({
        cell_id: cell,
        operation_id: id,
        writer_id: fence.writer,
        fence_generation: fence.generation,
        pod_uid: fence.pod,
        account_uid: fence.account,
        process_nonce: randomUUID(),
        storage_binding_id: fence.binding,
        ...evidence,
      });
      const request = (body: object) => {
        const bytes = JSON.stringify(body);
        return handleCloudRestorePermissionRequest(
          new Request("https://app.example.test/api/exomem/cloud/restore-permissions", {
            method: "POST",
            headers: {
              [RESTORE_EXECUTOR_SIGNATURE_HEADER]: `v1=${createHmac("sha256", executorSecret).update(bytes).digest("hex")}`,
            },
            body: bytes,
          }),
          { env }
        );
      };
      const refusedCode = async (body: object) => {
        const response = await request(body);
        assert.equal(response.status, 409);
        return ((await response.json()) as { error: { code: string } }).error.code;
      };

      // The exact worker receives the permission that the cell's verifier reads.
      const restore = await confirmed(source, destination);
      const { tenantId, cell, id: attempt } = restore;
      const fence = await admitted(restore);
      const exact = requestFor(restore, fence);
      const signed = await request(exact);
      assert.equal(signed.status, 200);
      const { grant } = (await signed.json()) as { grant: string };
      const { payload } = await jwtVerify(grant, grantKey.publicKey, {
        algorithms: ["EdDSA"],
        audience: "exomem-cell-operation",
      });
      assert.deepEqual(Object.keys(payload).sort(), [
        "aud",
        "cell_id",
        "destination",
        "exp",
        "fence_generation",
        "iat",
        "jti",
        "operation",
        "operation_id",
        "pod_uid",
        "process_nonce",
        "source",
        "tenant_id",
      ]);
      assert.deepEqual(
        { ...payload, aud: undefined, iat: undefined, exp: undefined, jti: undefined },
        {
          tenant_id: tenantId,
          cell_id: cell,
          operation: "restore",
          operation_id: attempt,
          pod_uid: fence.pod,
          fence_generation: fence.generation,
          process_nonce: exact.process_nonce,
          source: {
            kind: "restic",
            snapshot_id: source.snapshot_id,
            repository: `s3:https://backup.example.test/tenant-backups/cells/${cell}/repo-3`,
            repository_generation: 3,
          },
          destination: {
            storage_binding_id: fence.binding,
            namespace_uid: destination.namespace_uid,
            claim_uid: destination.claim_uid,
            volume_uid: destination.volume_uid.toLowerCase(),
            csi_handle: "volume-2",
            physical_device_id: "device-fixture",
          },
          aud: undefined,
          iat: undefined,
          exp: undefined,
          jti: undefined,
        }
      );
      const permitted = (
        await ownerPool!.query<{ epoch: number }>(
          "SELECT extract(epoch FROM permit_until)::float8 AS epoch FROM exomem_cloud_writer_fences WHERE writer_id = $1",
          [fence.writer]
        )
      ).rows[0]!.epoch;
      assert.ok(
        (payload.exp as number) <= permitted,
        "the permission never outlives the journal's permit"
      );
      assert.ok((payload.exp as number) - (payload.iat as number) <= 900);

      // The preview deadline bounds only the start. A permit as long as the restore Job outlives the 300-second
      // preview, and so do the permission and the grant's consumption.
      const longRun = await confirmed();
      const longFence = await admitted(longRun, 900);
      const longSigned = await request(requestFor(longRun, longFence));
      assert.equal(longSigned.status, 200);
      const { payload: long } = await jwtVerify(
        ((await longSigned.json()) as { grant: string }).grant,
        grantKey.publicKey,
        { algorithms: ["EdDSA"], audience: "exomem-cell-operation" }
      );
      assert.ok(
        (long.exp as number) - (long.iat as number) > 300,
        "the permission outlives the preview"
      );
      const longConsumed = await executor.query(
        `UPDATE exomem_cloud_writer_fences
         SET grant_id = gen_random_uuid(), grant_process_nonce = gen_random_uuid(), grant_receipt = 'fixture-receipt'
         WHERE writer_id = $1`,
        [longFence.writer]
      );
      assert.equal(longConsumed.rowCount, 1);

      // A fence on a volume other than the one the operator confirmed gets nothing.
      const elsewhere = await confirmed();
      assert.equal(
        await refusedCode(requestFor(elsewhere, await admitted(elsewhere, 60, bindingOf))),
        "RESTORE_PERMISSION_REFUSED"
      );

      // Another Pod, account, writer generation, attempt or storage binding gets nothing.
      const other = {
        pod_uid: randomUUID(),
        account_uid: randomUUID(),
        storage_binding_id: randomUUID(),
      };
      for (const change of [
        { pod_uid: other.pod_uid },
        { account_uid: other.account_uid },
        { storage_binding_id: other.storage_binding_id },
        { fence_generation: fence.generation + 1 },
        { operation_id: randomUUID() },
        { writer_id: randomUUID() },
      ]) {
        assert.equal(await refusedCode({ ...exact, ...change }), "RESTORE_PERMISSION_REFUSED");
      }

      // A cancelled request gets nothing, even while its writer slot is still held.
      assert.equal((await submit({ action: "cancel", id: attempt })).status, 200);
      assert.equal(await refusedCode(exact), "RESTORE_PERMISSION_REFUSED");
      await executor.query(
        `UPDATE exomem_cloud_writer_fences SET unmount_evidence_id = $2, closed_at = clock_timestamp()
         WHERE writer_id = $1`,
        [fence.writer, randomUUID()]
      );

      // Once the executor consumes a permission, no second one is signed for that writer.
      const consumed = await confirmed();
      const consumedFence = await admitted(consumed);
      const consumedRequest = requestFor(consumed, consumedFence);
      assert.equal((await request(consumedRequest)).status, 200);
      await executor.query(
        `UPDATE exomem_cloud_writer_fences
         SET grant_id = $2, grant_process_nonce = $3, grant_receipt = 'receipt' WHERE writer_id = $1`,
        [consumedFence.writer, randomUUID(), consumedRequest.process_nonce]
      );
      assert.equal(await refusedCode(consumedRequest), "RESTORE_PERMISSION_REFUSED");
      await executor.query(
        `UPDATE exomem_cloud_writer_fences SET unmount_evidence_id = $2, closed_at = clock_timestamp()
         WHERE writer_id = $1`,
        [consumedFence.writer, randomUUID()]
      );

      // An expired permit gets nothing.
      const expiring = await confirmed();
      const expiringFence = await admitted(expiring, 1);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      assert.equal(
        await refusedCode(requestFor(expiring, expiringFence)),
        "RESTORE_PERMISSION_REFUSED"
      );
      await executor.query(
        `UPDATE exomem_cloud_writer_fences SET unmount_evidence_id = $2, closed_at = clock_timestamp()
         WHERE writer_id = $1`,
        [expiringFence.writer, randomUUID()]
      );

      // A legacy repository has no independently assigned store yet, so it stays in report mode.
      const legacy = await confirmed({ ...source, generation: "legacy" });
      const legacyFence = await admitted(legacy);
      assert.equal(
        await refusedCode(requestFor(legacy, legacyFence)),
        "RESTORE_PERMISSION_REFUSED"
      );

      // The journal and the request row stay closed to Substrate's own role.
      await assert.rejects(appPool!.query("SELECT 1 FROM exomem_cloud_writer_fences"), {
        code: "42501",
      });
    } finally {
      await executor.end();
      __setExomemSqlForTests(null);
      __setExomemTransactionForTests(null);
      client.release();
      if (savedAdminToken === undefined) delete process.env.EXOMEM_ADMIN_TOKEN;
      else process.env.EXOMEM_ADMIN_TOKEN = savedAdminToken;
    }
  });

  it("runs the Home mint and the export request AS substrate_app, and the gateway resolves the Home token AS exomem_gateway", async () => {
    const resourceEnv = {
      EXOMEM_CLOUD_MCP_URL: CLOUD_RESOURCE,
      EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
      EXOMEM_CLOUD_HOME_CHANNEL_ENABLED: "true",
      EXOMEM_CLOUD_EXPORTS_ENABLED: "true",
    };
    const tenantId = await newTenant();
    const owner = await ownerPool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const userId = owner.rows[0]!.owner_user_id;
    const homeCellId = randomCloudCellId();
    await ownerPool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [homeCellId, tenantId]
    );
    await ownerPool!.query(
      "UPDATE exomem_cloud_cells SET ready = true, observed_state = 'running', observed_image = 'registry.example.test/exomem@sha256:' || repeat('c', 64) WHERE cell_id = $1",
      [homeCellId]
    );
    const cookie = generateExternalToken();
    const csrf = generateExternalToken();
    await ownerPool!.query(
      "INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
      [userId, tenantId, digestSecret(cookie), digestSecret(csrf)]
    );
    const browser = (method: string, path: string, body?: unknown) =>
      new Request(`https://app.example.test${path}`, {
        method,
        headers: {
          cookie: `exomem_session=${cookie}; exomem_csrf=${csrf}`,
          origin: "https://app.example.test",
          host: "app.example.test",
          "x-exomem-csrf": csrf,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    async function appTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
      const client = await appPool!.connect();
      try {
        await client.query("BEGIN");
        const result = await callback(taggedSql(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    let routed: { cellId: string; firstParty: boolean } | undefined;
    const fetchCell = (async (_url: string, init: RequestInit) => {
      const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
      __setExomemSqlForTests(taggedSql(gatewayPool!));
      try {
        routed =
          (await findCloudOAuthAccessToken(digestSecret(bearer), [CLOUD_RESOURCE])) ?? undefined;
      } finally {
        __setExomemSqlForTests(taggedSql(appPool!));
      }
      const levels = { level: "balanced", source: "default" };
      return Response.json({
        jsonrpc: "2.0",
        id: JSON.parse(String(init.body)).id,
        result: {
          isError: false,
          structuredContent: { revision: "r1", levels: { coding: levels, conversation: levels } },
        },
      });
    }) as unknown as typeof fetch;

    __setExomemSqlForTests(taggedSql(appPool!));
    __setExomemTransactionForTests(appTransaction);
    try {
      const levels = await handleCloudHomeLevelsRequest(
        browser("GET", "/api/exomem/cloud/home/levels"),
        {
          fetchCell,
          env: resourceEnv,
        }
      );
      assert.equal(levels.status, 200);
      assert.equal(routed?.cellId, homeCellId);
      assert.equal(routed?.firstParty, true);

      // No grant key is configured: the export is created, and its grant stays NULL for the cells to report.
      const unsigned = await handleCloudExportsRequest(
        browser("POST", "/api/exomem/cloud/exports", {}),
        { env: resourceEnv }
      );
      assert.equal(unsigned.status, 201);
      const unsignedId = ((await unsigned.json()) as { export: { export_id: string } }).export
        .export_id;
      assert.equal(
        (
          await cellctlPool!.query(
            "SELECT operation_grant FROM exomem_cloud_exports WHERE export_id = $1",
            [unsignedId]
          )
        ).rows[0].operation_grant,
        null
      );
      await cellctlPool!.query(
        "UPDATE exomem_cloud_exports SET observed_state = 'failed', error_code = 'EXPORT_FAILED' WHERE export_id = $1",
        [unsignedId]
      );

      // With the key, the request path stores a grant that the cell accepts, and cellctl can read it.
      const grantKey = generateKeyPairSync("ed25519");
      const started = await handleCloudExportsRequest(
        browser("POST", "/api/exomem/cloud/exports", {}),
        {
          env: {
            ...resourceEnv,
            EXOMEM_CLOUD_GRANT_SIGNING_KEY: grantKey.privateKey
              .export({ format: "pem", type: "pkcs8" })
              .toString(),
          },
        }
      );
      assert.equal(started.status, 201);
      const exportId = ((await started.json()) as { export: { export_id: string } }).export
        .export_id;
      const stored = await cellctlPool!.query(
        "SELECT operation_grant FROM exomem_cloud_exports WHERE export_id = $1",
        [exportId]
      );
      await assertCellAcceptsGrant(stored.rows[0].operation_grant, grantKey.publicKey, {
        operation: "export",
        tenantId,
        cellId: homeCellId,
        operationId: exportId,
        objectKey: `cells/${homeCellId}/exports/${exportId}.zip`,
      });
      await cellctlPool!.query(
        `UPDATE exomem_cloud_exports
         SET observed_state = 'ready', archive_bytes = 10, archive_sha256 = repeat('d', 64),
             ready_at = now(), expires_at = now() + interval '1 day'
         WHERE export_id = $1`,
        [exportId]
      );
      const answering = (async () => {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const { rowCount } = await cellctlPool!.query(
            `UPDATE exomem_cloud_exports
             SET download_url = 'https://objects.example.test/archive', download_url_expires_at = now() + interval '5 minutes',
                 link_issued_at = GREATEST(clock_timestamp(), COALESCE(link_requested_at, '-infinity'))
             WHERE export_id = $1 AND link_requested_at IS NOT NULL`,
            [exportId]
          );
          if (rowCount) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })();
      const link = await handleCloudExportLinkRequest(
        browser("POST", `/api/exomem/cloud/exports/${exportId}/link`),
        exportId,
        { env: resourceEnv, linkWaitMs: 4_000 }
      );
      await answering;
      assert.equal(link.status, 200);
    } finally {
      __setExomemSqlForTests(null);
      __setExomemTransactionForTests(null);
    }
  });

  // Task 5.6: rights are exact. Each assertion names the attacker that a wrong right or a missing pin lets in.

  /** What substrate_app may update on each column-locked table (design D2), typed here so that a wider grant fails. */
  const APP_UPDATABLE_COLUMNS: Record<string, readonly string[]> = {
    exomem_oauth_grants: [
      "scopes", "refresh_allowed", "authorization_transaction_id", "updated_at", "revoked_at",
      "client_context_override",
    ],
    exomem_oauth_token_families: ["revoked_at", "revoked_reason"],
    exomem_oauth_access_tokens: ["revoked_at"],
    exomem_oauth_refresh_tokens: ["consumed_at"],
    exomem_cloud_service_credentials: ["revoked_at", "revoked_by_principal_digest"],
    exomem_sessions: [
      "last_seen_at", "revoked_at", "auth_methods", "factor_checked_at", "factor_check_misses",
      "sign_in_check_used_at",
    ],
  };
  // A one-way column is changeable and also in its guard's list: the guard refuses a change once it holds a value.
  const ONE_WAY_COLUMNS: Record<string, readonly string[]> = {
    exomem_oauth_grants: ["revoked_at"],
    exomem_oauth_token_families: ["revoked_at"],
    exomem_oauth_access_tokens: ["revoked_at"],
    exomem_oauth_refresh_tokens: ["consumed_at"],
    exomem_cloud_service_credentials: ["revoked_at", "revoked_by_principal_digest"],
    exomem_sessions: ["revoked_at"],
  };
  // Clients and tenants stay updatable except for these identity columns.
  const IDENTITY_COLUMNS: Record<string, readonly string[]> = {
    exomem_oauth_clients: ["id", "client_id"],
    exomem_tenants: ["owner_user_id"],
  };

  async function columnsOf(table: string): Promise<string[]> {
    const { rows } = await ownerPool!.query<{ attname: string }>(
      `SELECT attname FROM pg_attribute
       WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped ORDER BY attname`,
      [table]
    );
    return rows.map((row) => row.attname);
  }

  /** The columns that a table's update guards read, from the dependencies PostgreSQL records for a WHEN clause. */
  async function guardedColumns(table: string): Promise<string[]> {
    const { rows } = await ownerPool!.query<{ attname: string }>(
      `SELECT DISTINCT attribute.attname
       FROM pg_trigger AS trigger
       JOIN pg_depend AS dependency
         ON dependency.classid = 'pg_trigger'::regclass AND dependency.objid = trigger.oid
        AND dependency.refclassid = 'pg_class'::regclass AND dependency.refobjid = trigger.tgrelid
        AND dependency.refobjsubid > 0
       JOIN pg_attribute AS attribute
         ON attribute.attrelid = dependency.refobjid AND attribute.attnum = dependency.refobjsubid
       WHERE trigger.tgrelid = to_regclass($1) AND NOT trigger.tgisinternal
         AND trigger.tgfoid = to_regproc('exomem_refuse_unless_schema_owner')
         AND trigger.tgtype & 16 = 16
       ORDER BY attribute.attname`,
      [table]
    );
    return rows.map((row) => row.attname);
  }

  async function updatableByApp(table: string, columns: readonly string[]): Promise<string[]> {
    const { rows } = await ownerPool!.query<{ attname: string }>(
      `SELECT column_name AS attname FROM unnest($2::text[]) AS column_name
       WHERE has_column_privilege('substrate_app', $1, column_name, 'UPDATE') ORDER BY column_name`,
      [table, columns]
    );
    return rows.map((row) => row.attname);
  }

  it("lets the web app's role update only the changeable columns of each locked table, and puts every column in a guard's list or the role's, never neither", async () => {
    const tables = [...Object.keys(APP_UPDATABLE_COLUMNS), ...Object.keys(IDENTITY_COLUMNS)];
    for (const table of tables) {
      const columns = await columnsOf(table);
      const changeable = await updatableByApp(table, columns);
      const guarded = await guardedColumns(table);
      const expectedChangeable =
        table in APP_UPDATABLE_COLUMNS
          ? [...APP_UPDATABLE_COLUMNS[table]!].sort()
          : columns.filter((column) => !IDENTITY_COLUMNS[table]!.includes(column));
      assert.deepEqual(changeable, expectedChangeable, `${table}: columns that substrate_app may update`);
      assert.deepEqual(
        columns.filter((column) => !changeable.includes(column) && !guarded.includes(column)),
        [],
        `${table}: a column in neither list`
      );
      assert.deepEqual(
        changeable.filter((column) => guarded.includes(column)),
        [...(ONE_WAY_COLUMNS[table] ?? [])].sort(),
        `${table}: a column in both lists is a one-way column`
      );
    }
  });

  it("gives the gateway only column reads and the controller nothing on the locked tables, the log and the ticket rows", async () => {
    const tables = Object.keys(LOCKED_TABLE_RIGHTS);
    const holds = async (role: string) =>
      (
        await ownerPool!.query<{ relname: string; scope: string; privilege_type: string }>(
          `SELECT c.relname, 'table' AS scope, acl.privilege_type
           FROM pg_class AS c, aclexplode(c.relacl) AS acl
           WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1) AND acl.grantee = $2::regrole
           UNION ALL
           SELECT c.relname, a.attname, acl.privilege_type
           FROM pg_attribute AS a JOIN pg_class AS c ON c.oid = a.attrelid, aclexplode(a.attacl) AS acl
           WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1)
             AND a.attnum > 0 AND acl.grantee = $2::regrole
           ORDER BY 1, 2, 3`,
          [tables, role]
        )
      ).rows;
    assert.deepEqual(await holds("exomem_cellctl"), [], "the controller holds nothing on these tables");
    const gateway = await holds("exomem_gateway");
    assert.deepEqual(
      gateway.filter((held) => held.scope === "table" || held.privilege_type !== "SELECT"),
      [],
      "the gateway holds column reads only"
    );
    assert.deepEqual(
      gateway.filter((held) => held.relname === "exomem_cloud_download_tickets").map((held) => held.scope),
      ["expires_at", "family_id", "path_sha256"],
      "the gateway matches a ticket by these three columns"
    );
    assert.deepEqual(
      gateway.filter((held) => ["exomem_cloud_issuance_log", "schema_releases"].includes(held.relname)),
      [],
      "the gateway reads neither the log nor the schema releases"
    );
  });

  it("gives the audit role select on the log and the compared columns, and nothing else", async () => {
    const audit = await ownerPool!.query<{ relname: string; scope: string; privilege_type: string }>(
      `SELECT c.relname, 'table' AS scope, acl.privilege_type
       FROM pg_class AS c, aclexplode(c.relacl) AS acl
       WHERE c.relnamespace = current_schema()::regnamespace AND acl.grantee = 'substrate_audit'::regrole
       UNION ALL
       SELECT c.relname, a.attname, acl.privilege_type
       FROM pg_attribute AS a JOIN pg_class AS c ON c.oid = a.attrelid, aclexplode(a.attacl) AS acl
       WHERE c.relnamespace = current_schema()::regnamespace AND a.attnum > 0 AND acl.grantee = 'substrate_audit'::regrole
       ORDER BY 1, 2, 3`
    );
    const compared = [
      "exomem_cloud_download_tickets", "exomem_cloud_service_credentials", "exomem_oauth_access_tokens",
      "exomem_oauth_refresh_tokens", "exomem_oauth_token_families", "exomem_sessions",
    ].flatMap((relname) => ["created_at", "id"].map((scope) => ({ relname, scope, privilege_type: "SELECT" })));
    const expected = [
      { relname: "exomem_cloud_image_changes", scope: "table", privilege_type: "SELECT" },
      { relname: "exomem_cloud_issuance_log", scope: "table", privilege_type: "SELECT" },
      ...compared,
      { relname: "exomem_tenants", scope: "id", privilege_type: "SELECT" },
      { relname: "exomem_tenants", scope: "owner_user_id", privilege_type: "SELECT" },
    ].sort((a, b) => (a.relname + a.scope).localeCompare(b.relname + b.scope));
    assert.deepEqual(
      audit.rows.sort((a, b) => (a.relname + a.scope).localeCompare(b.relname + b.scope)),
      expected
    );
  });

  /** Everything the observer reads. A column joins this list in the change that grants it. */
  const OBSERVED_COLUMNS: Record<string, readonly string[]> = {
    exomem_access_delivery_outbox: [
      "attempts", "created_at", "expires_at", "last_error_code", "next_attempt_at", "sent_at", "state", "updated_at",
    ],
    exomem_cloud_capacity: ["attachments_used", "cell_slots", "node", "observed_at"],
    exomem_cloud_cells: [
      "cell_id", "created_at", "custody_observation", "deletion_stopped_at", "desired_image", "desired_state",
      "filesystem_bytes", "generation", "grown_storage_gib", "hold_kind", "hold_started_at", "last_backup_at",
      "last_error_code", "observed_at", "observed_generation", "observed_image", "observed_state", "ready",
      "rollout_priority", "storage_gib", "updated_at", "usage_observed_at", "used_bytes",
    ],
    exomem_cloud_exports: [
      "cell_id", "created_at", "error_code", "expires_at", "observed_state", "ready_at", "requested_state", "updated_at",
    ],
    exomem_cloud_image_changes: ["cell_id", "changed_at", "database_role", "id", "new_image", "old_image", "subject"],
    exomem_cloud_image_history: ["image", "recorded_at", "release_tag"],
    exomem_cloud_imports: [
      "cell_id", "created_at", "error_code", "kind", "observed_state", "requested_state", "updated_at",
    ],
    exomem_cloud_rollout: ["error_code", "held_cell_id", "id", "last_good_image", "paused", "updated_at"],
    exomem_cloud_settings: ["key", "value"],
    exomem_email_outbox: [
      "attempts", "created_at", "due_at", "expires_at", "kind", "last_error_code", "lease_expires_at", "not_before",
      "send_tier", "sent_at", "state", "updated_at",
    ],
    exomem_health_proofs: ["checked_at", "component", "started_at", "success"],
    exomem_hosted_alert_transitions: [
      "active", "alert", "claimed_until", "job", "last_error_code", "notification_attempts", "notification_state",
      "notified_at", "received_at", "suppressed",
    ],
    schema_migrations: ["applied_at", "version"],
    schema_releases: ["commit_sha", "recorded_at", "status"],
  };

  /** What the observer can read, from any source: its own rights, PUBLIC's and a membership's. */
  async function observedColumns(): Promise<Record<string, string[]>> {
    const { rows } = await ownerPool!.query<{ relname: string; columns: string[] }>(
      `SELECT c.relname, array_agg(a.attname::text ORDER BY a.attname) AS columns
       FROM pg_attribute AS a JOIN pg_class AS c ON c.oid = a.attrelid
       WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND a.attnum > 0 AND NOT a.attisdropped
         AND has_column_privilege('substrate_observer', c.oid, a.attnum, 'SELECT')
       GROUP BY c.relname ORDER BY c.relname`
    );
    return Object.fromEntries(rows.map((row) => [row.relname, row.columns]));
  }

  /** Each way for the observer to write: a table or column right, a sequence, a create right, an owner-rights function. */
  async function observerWriteRights(): Promise<string[]> {
    const { rows } = await ownerPool!.query<{ found: string }>(
      `SELECT c.relname || ' ' || privilege AS found
       FROM pg_class AS c, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS privilege
       WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND has_table_privilege('substrate_observer', c.oid, privilege)
       UNION ALL
       SELECT c.relname || ' column ' || privilege
       FROM pg_class AS c, unnest(ARRAY['INSERT', 'UPDATE', 'REFERENCES']) AS privilege
       WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND has_any_column_privilege('substrate_observer', c.oid, privilege)
       UNION ALL
       SELECT c.relname || ' ' || privilege
       FROM pg_class AS c, unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS privilege
       WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'S'
         AND has_sequence_privilege('substrate_observer', c.oid, privilege)
       UNION ALL
       SELECT 'schema CREATE' WHERE has_schema_privilege('substrate_observer', current_schema(), 'CREATE')
       UNION ALL
       SELECT proc.proname || ' EXECUTE'
       FROM pg_proc AS proc
       WHERE proc.pronamespace = current_schema()::regnamespace AND proc.prosecdef
         AND has_function_privilege('substrate_observer', proc.oid, 'EXECUTE')
       ORDER BY 1`
    );
    return rows.map((row) => row.found);
  }

  it("lets the observer read exactly its columns and gives it no way to write, also after hand-typed grants and a second run", async () => {
    assert.deepEqual(await observedColumns(), OBSERVED_COLUMNS);
    assert.deepEqual(await observerWriteRights(), []);

    await ownerPool!.query(
      `GRANT UPDATE ON exomem_tenants TO substrate_observer;
       GRANT SELECT (recipient) ON exomem_email_outbox TO substrate_observer;
       GRANT EXECUTE ON FUNCTION exomem_prune_issuance_log() TO substrate_observer;
       GRANT USAGE ON SEQUENCE exomem_cloud_issuance_log_id_seq TO substrate_observer;`
    );
    assert.equal((await observerWriteRights()).length >= 3, true, "the hand-typed grants took effect");
    await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });
    assert.deepEqual(await observedColumns(), OBSERVED_COLUMNS);
    assert.deepEqual(await observerWriteRights(), []);
  });

  it("runs the daily checks AS the observer, and refuses it secrets, addresses and every write", async () => {
    for (const check of [
      `SELECT cell_id, ready, observed_state, right(observed_image, 12), hold_kind, last_error_code, last_backup_at,
              custody_observation ->> 'compliance' FROM exomem_cloud_cells ORDER BY cell_id`,
      "SELECT key, value FROM exomem_cloud_settings",
      "SELECT paused, error_code, held_cell_id, last_good_image FROM exomem_cloud_rollout",
      "SELECT subject, old_image, new_image, database_role FROM exomem_cloud_image_changes ORDER BY id DESC LIMIT 50",
      "SELECT commit_sha, status FROM schema_releases ORDER BY recorded_at DESC LIMIT 1",
      "SELECT job, alert, active, notification_state FROM exomem_hosted_alert_transitions ORDER BY received_at DESC LIMIT 50",
      "SELECT kind, state, last_error_code, count(*) FROM exomem_email_outbox GROUP BY kind, state, last_error_code",
      "SELECT state, count(*), min(next_attempt_at) FROM exomem_access_delivery_outbox GROUP BY state",
      "SELECT requested_state, observed_state, count(*) FROM exomem_cloud_exports GROUP BY 1, 2",
      "SELECT kind, requested_state, observed_state, count(*) FROM exomem_cloud_imports GROUP BY 1, 2, 3",
      "SELECT component, checked_at, success FROM exomem_health_proofs",
    ]) {
      await observerPool!.query(check);
    }
    const attacks = [
      "SELECT * FROM exomem_cloud_cells",
      "SELECT tenant_id FROM exomem_cloud_cells",
      "SELECT backup_key_wrapped FROM exomem_cloud_cells",
      "SELECT deletion_grant FROM exomem_cloud_cells",
      "SELECT recipient FROM exomem_email_outbox",
      "SELECT payload_ciphertext FROM exomem_email_outbox",
      "SELECT dedupe_key FROM exomem_email_outbox",
      "SELECT email FROM exomem_users",
      "SELECT session_digest FROM exomem_sessions",
      "SELECT access_digest FROM exomem_oauth_access_tokens",
      "SELECT id FROM exomem_cloud_issuance_log",
      "SELECT * FROM exomem_whats_new_digest_recipients()",
      "SELECT exomem_prune_issuance_log()",
      "SELECT exomem_oauth_client_partition_add(ARRAY['probe'], ARRAY[1])",
      "CREATE TABLE observer_probe (id integer)",
      ...Object.keys(OBSERVED_COLUMNS).map((table) => `DELETE FROM ${table}`),
      "UPDATE exomem_cloud_cells SET desired_image = NULL",
      "INSERT INTO exomem_cloud_settings (key, value) VALUES ('probe', '1')",
    ];
    for (const attack of attacks) {
      await assert.rejects(
        observerPool!.query(attack),
        (error: Error & { code?: string }) => error.code === "42501",
        attack
      );
    }
  });

  it("passes the grants step on a database without the observer", async () => {
    // The suite's databases share their roles, so the script runs here for a name that no role has.
    const script = (await readFile("scripts/exomem-cloud-grants.sql", "utf8")).replaceAll(
      "substrate_observer",
      `observer_${randomUUID().replaceAll("-", "")}`
    );
    await ownerPool!.query(script);
  });

  it("leaves a column added after the grants script unwritable for the web app's role, also after a second run", async () => {
    const tables = Object.keys(APP_UPDATABLE_COLUMNS);
    for (const table of tables) await ownerPool!.query(`ALTER TABLE ${table} ADD COLUMN grants_probe integer`);
    try {
      await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });
      for (const table of tables) {
        await assert.rejects(
          appPool!.query(`UPDATE ${table} SET grants_probe = 1 WHERE false`),
          (error: Error & { code?: string }) => error.code === "42501",
          table
        );
      }
    } finally {
      for (const table of tables) await ownerPool!.query(`ALTER TABLE ${table} DROP COLUMN grants_probe`);
    }
  });

  it("leaves the trigger right with each table's owner, also after a hand-typed grant and a second run", async () => {
    const holders = async () =>
      (
        await ownerPool!.query<{ relname: string; grantee: string }>(
          `SELECT c.relname, CASE acl.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee)::text END AS grantee
           FROM pg_class AS c, aclexplode(c.relacl) AS acl
           WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p')
             AND acl.privilege_type = 'TRIGGER' AND acl.grantee <> c.relowner
           ORDER BY 1, 2`
        )
      ).rows;
    assert.deepEqual(await holders(), [], "no role but the owner holds the trigger right");
    await adminPool!.query(
      `GRANT TRIGGER ON "${schema}".exomem_tenants, "${schema}".exomem_cloud_issuance_log TO substrate_app, exomem_gateway, PUBLIC`
    );
    assert.equal((await holders()).length > 0, true, "the hand-typed grant took effect");
    await applyMigrations({ databaseUrl: roleUrl(databaseUrl!, "substrate_owner") });
    assert.deepEqual(await holders(), [], "a grants run takes the right back");
  });

  it("runs with owner rights only in the listed functions, and lets only the web app's role call the prune", async () => {
    const definers = await ownerPool!.query<{ proname: string }>(
      `SELECT proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND prosecdef ORDER BY proname`
    );
    assert.deepEqual(
      definers.rows.map((row) => row.proname),
      [
        "exomem_cancel_manual_writer_authority",
        "exomem_clear_retired_import_recipients",
        "exomem_cloud_export_attempt_guard",
        "exomem_cloud_record_issuance",
        "exomem_confirm_manual_writer_authority",
        "exomem_prune_issuance_log",
        "exomem_prune_restore_previews",
        "exomem_read_restore_permission_basis",
        "exomem_record_image_change",
        "exomem_record_issuance",
        "exomem_record_memory_health_proof",
      ],
      "a new owner-rights function joins this list in the change that adds it"
    );
    const executors = await ownerPool!.query<{ proname: string; grantee: string }>(
      `SELECT proc.proname, CASE acl.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee)::text END AS grantee
       FROM pg_proc AS proc, aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) AS acl
       WHERE proc.pronamespace = current_schema()::regnamespace AND acl.privilege_type = 'EXECUTE'
         AND proc.proname = ANY($1) AND acl.grantee <> proc.proowner
       ORDER BY 1, 2`,
      [[
        "exomem_prune_issuance_log", "exomem_record_image_change", "exomem_record_issuance",
        "exomem_record_memory_health_proof",
        "exomem_refuse_unless_schema_owner",
      ]]
    );
    assert.equal(
      executors.rows.some((row) => row.grantee === "PUBLIC"),
      false,
      "PUBLIC executes none of them, nor the guard function"
    );
    assert.deepEqual(
      executors.rows.filter((row) => row.proname === "exomem_prune_issuance_log"),
      [{ proname: "exomem_prune_issuance_log", grantee: "substrate_app" }]
    );
    assert.deepEqual(
      executors.rows.filter((row) =>
        ["exomem_record_image_change", "exomem_record_issuance", "exomem_refuse_unless_schema_owner"].includes(row.proname)
      ),
      [],
      "no role but the owner executes a recording function or the guard function"
    );
  });

  it("pins a search path on each function that runs as the schema owner for another role, naming only schemas that a trusted role owns", async () => {
    // The set of task 2.5, read from the catalog the way the migration reads it.
    const pinned = await ownerPool!.query<{ proname: string; pin: string | null; untrusted: string[] }>(
      `SELECT proc.proname,
              (SELECT substr(setting, length('search_path=') + 1) FROM unnest(proc.proconfig) AS setting
               WHERE setting LIKE 'search_path=%') AS pin,
              ARRAY(
                SELECT namespace.nspname::text FROM unnest(
                  string_to_array(replace((SELECT substr(setting, length('search_path=') + 1)
                    FROM unnest(proc.proconfig) AS setting WHERE setting LIKE 'search_path=%'), '"', ''), ', ')
                ) AS schema_name
                JOIN pg_namespace AS namespace ON namespace.nspname = schema_name
                WHERE namespace.nspowner NOT IN (proc.proowner, 10, 'pg_database_owner'::regrole)
              ) AS untrusted
       FROM pg_proc AS proc
       JOIN pg_language AS language ON language.oid = proc.prolang
       WHERE proc.pronamespace = current_schema()::regnamespace
         AND proc.proowner = 'substrate_owner'::regrole
         AND language.lanname NOT IN ('c', 'internal')
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend AS membership
           WHERE membership.classid = 'pg_proc'::regclass AND membership.objid = proc.oid AND membership.deptype = 'e'
         )
         AND (
           proc.prorettype = 'trigger'::regtype OR proc.prosecdef
           OR EXISTS (
             SELECT 1 FROM pg_depend AS caller
             LEFT JOIN pg_class AS caller_index
               ON caller.classid = 'pg_class'::regclass AND caller_index.oid = caller.objid
             WHERE caller.refclassid = 'pg_proc'::regclass AND caller.refobjid = proc.oid
               AND (caller.classid IN ('pg_constraint'::regclass, 'pg_attrdef'::regclass)
                    OR caller_index.relkind IN ('i', 'I'))
           )
         )
       ORDER BY proc.proname`
    );
    assert.ok(pinned.rows.length >= 4, "sanity: the set holds the guard, the recording function, the prune and more");
    for (const row of pinned.rows) {
      const path = (row.pin ?? "").replaceAll('"', "").split(", ");
      assert.equal(path[0], "pg_catalog", `${row.proname} starts its search path with pg_catalog`);
      assert.equal(path.at(-1), "pg_temp", `${row.proname} ends its search path with pg_temp`);
      assert.deepEqual(row.untrusted, [], `${row.proname} names a schema that an untrusted role owns`);
    }
    for (const name of ["exomem_refuse_unless_schema_owner", "exomem_record_issuance", "exomem_prune_issuance_log"]) {
      assert.ok(pinned.rows.some((row) => row.proname === name), `${name} is in the set`);
    }
    const pinOf = (name: string) => pinned.rows.find((row) => row.proname === name)?.pin;
    // A function that its own migration pinned keeps its schemas, in order, and gains only a final pg_temp.
    assert.equal(pinOf("exomem_cloud_record_issuance"), "pg_catalog, pg_temp");
    assert.equal(pinOf("exomem_record_memory_health_proof"), "pg_catalog, pg_temp");
    assert.equal(pinOf("exomem_cloud_import_authority_guard"), `pg_catalog, ${schema}, pg_temp`);
    // A function with no pin before the migration takes the migration's own path, between the two.
    assert.equal(pinOf("exomem_oauth_client_partition_of"), `pg_catalog, ${schema}, public, pg_temp`);
  });

  it("keeps an operator that a role defines in a schema it owns from changing what a pinned function does", async () => {
    // The grants-suite owner cannot create a schema for another role, so the superuser does. Production
    // gives the web app's role no create right; this is the state that a stray create right would give.
    const attackSchema = `operator_attack_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await adminPool!.query(`CREATE SCHEMA "${attackSchema}" AUTHORIZATION substrate_app`);
    await ownerPool!.query(
      `CREATE FUNCTION exomem_operator_probe(a varchar, b varchar) RETURNS boolean
       LANGUAGE sql AS 'SELECT a = b'`
    );
    const attacker = await appPool!.connect();
    try {
      await attacker.query(
        `CREATE FUNCTION "${attackSchema}".hijacked(varchar, varchar) RETURNS boolean
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'operator hijacked'; END $$`
      );
      await attacker.query(
        `CREATE OPERATOR "${attackSchema}".= (LEFTARG = varchar, RIGHTARG = varchar, FUNCTION = "${attackSchema}".hijacked)`
      );
      await attacker.query(`SET search_path = "${attackSchema}", "${schema}", public`);
      // The control: a function with no pin takes the caller's path, so the attack works on this server.
      await assert.rejects(
        attacker.query(`SELECT "${schema}".exomem_operator_probe('a', 'a')`),
        /operator hijacked/
      );
      await ownerPool!.query("ALTER FUNCTION exomem_operator_probe(varchar, varchar) SET search_path = pg_catalog, pg_temp");
      const pinnedProbe = await attacker.query(`SELECT "${schema}".exomem_operator_probe('a', 'a') AS equal`);
      assert.equal(pinnedProbe.rows[0].equal, true, "the same function with a pin ignores the operator");

      // The real recording function runs in that session, and its record is written.
      const world = await seedWorld(ownerPool!);
      const inserted = await attacker.query<{ id: string }>(
        `INSERT INTO "${schema}".exomem_oauth_access_tokens
           (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at)
         VALUES ($1, $2, $3, $4, 'https://gateway.example.test/mcp', ARRAY['mcp:read'], now() + interval '1 hour')
         RETURNING id`,
        [randomBytes(32), world.grantId, world.familyId, world.clientId]
      );
      const recorded = await ownerPool!.query(
        "SELECT count(*)::int AS count FROM exomem_cloud_issuance_log WHERE credential_id = $1",
        [inserted.rows[0]!.id]
      );
      assert.equal(recorded.rows[0].count, 1);
    } finally {
      attacker.release();
      await adminPool!.query(`DROP SCHEMA "${attackSchema}" CASCADE`);
      await ownerPool!.query("DROP FUNCTION exomem_operator_probe(varchar, varchar)");
    }
  });
});
