import { Pool } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { TEST_ROLE_PASSWORD } from "./test-role-password";

// Production runs the web app's flows as its own database role, on the rights of
// scripts/exomem-cloud-grants.sql. A suite's own pool is the schema owner, which holds every right,
// so a flow that needs a right the grants script withholds passes there and fails in production.
// A suite hands its production code this pool instead, and keeps seeding and asserting on its own pool.
// The gateway reads the same tables as its own narrower role, so it has a pool of its own.
const FLOW_ROLE = "substrate_app";
const GATEWAY_ROLE = "exomem_gateway";
const FLOW_PASSWORD = TEST_ROLE_PASSWORD;

/** The web app role's login on the suite's schema, with the grants script applied for it. */
export function productionPool(scopedUrl: string, schema: string): Promise<Pool> {
  return rolePool(FLOW_ROLE, scopedUrl, schema);
}

/** The gateway role's login on the suite's schema, with the grants script applied for it. */
export function gatewayPool(scopedUrl: string, schema: string): Promise<Pool> {
  return rolePool(GATEWAY_ROLE, scopedUrl, schema);
}

async function rolePool(role: string, scopedUrl: string, schema: string): Promise<Pool> {
  const admin = new Pool({ connectionString: process.env.EXOMEM_TEST_DATABASE_URL });
  try {
    await admin.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
           CREATE ROLE ${role} LOGIN PASSWORD '${FLOW_PASSWORD}';
         ELSE
           ALTER ROLE ${role} WITH LOGIN PASSWORD '${FLOW_PASSWORD}';
         END IF;
       END
       $$;`
    );
    await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role}`);
  } finally {
    await admin.end();
  }
  // The role exists now, so the grants script gives it its rights.
  await applyMigrations({ databaseUrl: scopedUrl });
  const url = new URL(scopedUrl);
  url.username = role;
  url.password = FLOW_PASSWORD;
  const pool = new Pool({ connectionString: url.toString() });
  // A pool that quietly ran as another role would turn this proof into a pass on every right.
  const { rows } = await pool.query<{ role: string }>("SELECT current_user AS role");
  if (rows[0]?.role !== role) throw new Error(`${role} pool runs as ${rows[0]?.role}`);
  return pool;
}
