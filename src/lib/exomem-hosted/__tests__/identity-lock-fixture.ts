import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { TEST_ROLE_PASSWORD } from "./test-role-password";

// The identity lock and the issuance log are proven as the real roles, not as a superuser that
// holds every right. A schema owned by substrate_owner takes the migrations and the grants script,
// as production does; substrate_app, exomem_gateway, exomem_cellctl and substrate_audit are plain
// login roles with no other privilege.

const FIXTURE_ROLES = [
  "substrate_app",
  "exomem_cellctl",
  "exomem_gateway",
  "substrate_audit",
] as const;
export type LockState = "narrow" | "wide";

const PASSWORD = TEST_ROLE_PASSWORD;

export type LockFixture = {
  schema: string;
  /** The schema owner, which runs the migrations and holds every right. */
  owner: Pool;
  app: Pool;
  gateway: Pool;
  cellctl: Pool;
  audit: Pool;
  admin: Pool;
  /** `"<schema>".<name>`, so a statement reaches the real table whatever a session's temporary tables hold. */
  q(name: string): string;
  roleUrl(role: string): string;
  close(): Promise<void>;
};

async function ensureRole(admin: Pool, name: string): Promise<void> {
  await admin.query(
    `DO $$
     BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') THEN
         CREATE ROLE ${name} LOGIN PASSWORD '${PASSWORD}';
       ELSE
         ALTER ROLE ${name} WITH LOGIN PASSWORD '${PASSWORD}';
       END IF;
     END
     $$;`
  );
}

/**
 * A migrated schema in one of two rights states. The narrow state is what the grants script gives.
 * The wide state adds select, insert, update, delete and truncate on every table, the log included,
 * for the three service roles: the rights an earlier grants script gave, and more.
 */
export async function createLockFixture(
  state: LockState,
  options: { migrate?: boolean } = {}
): Promise<LockFixture> {
  const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL!;
  const schema = `lock_it_${state}_${randomUUID().replaceAll("-", "")}`;
  await ensureExomemPostgresTestExtensions(databaseUrl);
  const admin = new Pool({ connectionString: databaseUrl });
  for (const role of ["substrate_owner", ...FIXTURE_ROLES]) await ensureRole(admin, role);
  await admin.query(`CREATE SCHEMA "${schema}" AUTHORIZATION substrate_owner`);
  await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${FIXTURE_ROLES.join(", ")}`);

  const roleUrl = (role: string): string => {
    const url = new URL(databaseUrl);
    url.username = role;
    url.password = PASSWORD;
    url.searchParams.set("options", `-c search_path=${schema},public`);
    return url.toString();
  };
  if (options.migrate !== false) {
    await applyMigrations({ databaseUrl: roleUrl("substrate_owner") });
    if (state === "wide") {
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA "${schema}"
         TO substrate_app, exomem_gateway, exomem_cellctl`
      );
    }
  }
  const pools: Pool[] = [admin];
  const pool = (role: string): Pool => {
    const created = new Pool({ connectionString: roleUrl(role), max: 4 });
    pools.push(created);
    return created;
  };
  return {
    schema,
    owner: pool("substrate_owner"),
    app: pool("substrate_app"),
    gateway: pool("exomem_gateway"),
    cellctl: pool("exomem_cellctl"),
    audit: pool("substrate_audit"),
    admin,
    q: (name) => `"${schema}".${name}`,
    roleUrl,
    async close() {
      // Drop first: an open pool of a role keeps no lock on the schema.
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      for (const created of pools) await created.end();
    },
  };
}

export type World = {
  userId: string;
  tenantId: string;
  /** The tenant's one live cell. A service credential can be inserted only for a tenant that has one. */
  cellId: string;
  clientId: string;
  grantId: string;
  familyId: string;
  accessTokenId: string;
  accessDigest: Buffer;
  refreshTokenId: string;
  refreshDigest: Buffer;
  serviceCredentialId: string;
  sessionId: string;
  /** The same rows, spent: revoked, consumed. A guard keeps each of those times. */
  spent: {
    grantId: string;
    familyId: string;
    accessTokenId: string;
    refreshTokenId: string;
    serviceCredentialId: string;
    sessionId: string;
  };
};

const RESOURCE = "https://gateway.example.test/mcp";

/** A pinned client row; its redirect list and digest satisfy the table's checks. */
export async function seedClient(owner: Pool): Promise<string> {
  const redirectUris = JSON.stringify(["https://client.example.test/callback"]);
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO exomem_oauth_clients (
       client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
       client_platform, oauth_client_config_sha256
     ) VALUES ($1, 'pinned', true, $2::jsonb, digest(convert_to($2::jsonb::text, 'utf8'), 'sha256'),
               'claude', $3) RETURNING id`,
    [`https://client.example.test/${randomUUID()}.json`, redirectUris, "f".repeat(64)]
  );
  return rows[0]!.id;
}

/** One tenant with a live chain of credentials and a spent chain, written as the schema owner. */
export async function seedWorld(owner: Pool): Promise<World> {
  const id = async (text: string, values: unknown[] = []): Promise<string> =>
    (await owner.query<{ id: string }>(text, values)).rows[0]!.id;
  const userId = await id("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `lock-${randomUUID()}@example.test`,
  ]);
  const tenantId = await id("INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id", [
    userId,
  ]);
  const cellId = await seedCell(owner, tenantId);
  const clientId = await seedClient(owner);
  const chain = async (spent: boolean) => {
    const revokedAt = spent ? "now()" : "NULL";
    const grant = await id(
      `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes, revoked_at)
       VALUES ($1, $2, $3, $4, ARRAY['mcp:read'], ${revokedAt}) RETURNING id`,
      [userId, tenantId, clientId, `${RESOURCE}/${randomUUID()}`]
    );
    const family = await id(
      `INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at, revoked_at)
       VALUES ($1, $2, now() + interval '1 day', ${revokedAt}) RETURNING id`,
      [grant, clientId]
    );
    const accessDigest = randomBytes(32);
    const access = await id(
      `INSERT INTO exomem_oauth_access_tokens
         (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, ARRAY['mcp:read'], now() + interval '1 hour', ${revokedAt})
       RETURNING id`,
      [accessDigest, grant, family, clientId, RESOURCE]
    );
    const refreshDigest = randomBytes(32);
    const refresh = await id(
      `INSERT INTO exomem_oauth_refresh_tokens (refresh_digest, family_id, expires_at, consumed_at)
       VALUES ($1, $2, now() + interval '1 day', ${revokedAt}) RETURNING id`,
      [refreshDigest, family]
    );
    const credential = await id(
      `INSERT INTO exomem_cloud_service_credentials
         (tenant_id, principal, secret_digest, created_by_principal_digest, revoked_at, revoked_by_principal_digest)
       VALUES ($1, $2, $3, $4, ${revokedAt}, ${spent ? "$4" : "NULL"}) RETURNING id`,
      [tenantId, `service:t${randomBytes(6).toString("hex")}`, randomBytes(32), randomBytes(32)]
    );
    const session = await id(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, now() + interval '7 days', ${revokedAt}) RETURNING id`,
      [userId, tenantId, randomBytes(32), randomBytes(32)]
    );
    return { grant, family, access, accessDigest, refresh, refreshDigest, credential, session };
  };
  const live = await chain(false);
  const spent = await chain(true);
  return {
    userId,
    tenantId,
    cellId,
    clientId,
    grantId: live.grant,
    familyId: live.family,
    accessTokenId: live.access,
    accessDigest: live.accessDigest,
    refreshTokenId: live.refresh,
    refreshDigest: live.refreshDigest,
    serviceCredentialId: live.credential,
    sessionId: live.session,
    spent: {
      grantId: spent.grant,
      familyId: spent.family,
      accessTokenId: spent.access,
      refreshTokenId: spent.refresh,
      serviceCredentialId: spent.credential,
      sessionId: spent.session,
    },
  };
}

const CELL_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** A cell id as the table's check requires: sixteen characters of lower-case base32. */
export function randomCellId(): string {
  return Array.from(randomBytes(16), (byte) => CELL_ID_ALPHABET[byte % 32]).join("");
}

/** A running cell row for a tenant, written as the schema owner. Returns its cell id. */
async function seedCell(owner: Pool, tenantId: string): Promise<string> {
  const cellId = randomCellId();
  await owner.query(
    "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
    [cellId, tenantId]
  );
  return cellId;
}

/**
 * Waits until another session waits for the open transaction on `holder`. The wait is the proof
 * that a lock is held: a statement that never waits fails here, and a statement that is stuck
 * fails on the caller's statement timeout, so a wrong lock never shows as a pass or a hang.
 */
export async function waitForWaiter(observer: Pool, holder: PoolClient): Promise<void> {
  const { rows } = await holder.query<{ xid: string }>(
    "SELECT pg_current_xact_id()::xid::text AS xid"
  );
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const waiting = await observer.query(
      `SELECT 1 FROM pg_locks
       WHERE locktype = 'transactionid' AND NOT granted AND transactionid = $1::xid`,
      [rows[0]!.xid]
    );
    if (waiting.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("no statement waited for the open transaction");
}

/** Every row of a table as JSON, to compare before and after a refused statement. */
export async function tableSnapshot(owner: Pool, table: string): Promise<string> {
  const { rows } = await owner.query<{ snapshot: string }>(
    `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb)::text AS snapshot FROM ${table} AS t`
  );
  return rows[0]!.snapshot;
}
