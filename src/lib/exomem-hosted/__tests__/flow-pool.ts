import { Pool } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { TEST_ROLE_PASSWORD } from "./test-role-password";

// Production runs the web app's flows as its own database role, on the rights of
// scripts/exomem-cloud-grants.sql. A suite's own pool is the schema owner, which holds every right,
// so a flow that needs a right the grants script withholds passes there and fails in production.
// A suite hands its production code this pool instead, and keeps seeding and asserting on its own pool.
const FLOW_ROLE = "substrate_app";
const FLOW_PASSWORD = TEST_ROLE_PASSWORD;

/** The web app role's login on the suite's schema, with the grants script applied for it. */
export async function productionPool(scopedUrl: string, schema: string): Promise<Pool> {
  const admin = new Pool({ connectionString: process.env.EXOMEM_TEST_DATABASE_URL });
  try {
    await admin.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${FLOW_ROLE}') THEN
           CREATE ROLE ${FLOW_ROLE} LOGIN PASSWORD '${FLOW_PASSWORD}';
         ELSE
           ALTER ROLE ${FLOW_ROLE} WITH LOGIN PASSWORD '${FLOW_PASSWORD}';
         END IF;
       END
       $$;`
    );
    await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${FLOW_ROLE}`);
  } finally {
    await admin.end();
  }
  // The role exists now, so the grants script gives it its rights.
  await applyMigrations({ databaseUrl: scopedUrl });
  const url = new URL(scopedUrl);
  url.username = FLOW_ROLE;
  url.password = FLOW_PASSWORD;
  const pool = new Pool({ connectionString: url.toString() });
  // A pool that quietly ran as another role would turn this proof into a pass on every right.
  const { rows } = await pool.query<{ role: string }>("SELECT current_user AS role");
  if (rows[0]?.role !== FLOW_ROLE) throw new Error(`flow pool runs as ${rows[0]?.role}`);
  return pool;
}
