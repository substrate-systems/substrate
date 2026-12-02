import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import {
  createLockFixture,
  randomCellId,
  seedCell,
  seedClient,
  seedWorld,
  tableSnapshot,
  type LockFixture,
  type LockState,
  type World,
} from "./identity-lock-fixture";

// The identity lock (design D2) against the web app's own database role. Each attack runs twice:
// in the narrow state, which is what the grants script gives, and in the wide state, where the
// role also holds select, insert, update, delete and truncate on every table. In the wide state
// only the guards stand, so each refusal there names the guard.

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const LOCKED = "EXOMEM_ROW_LOCKED";

type Attack = {
  name: string;
  /** The table whose rows must be unchanged afterwards. */
  table: string;
  text: string;
  params?: unknown[];
  /** A guard refuses it in the wide state; otherwise a missing right does, in both states. */
  guard?: boolean;
};

type Victims = {
  grantId: string;
  clientId: string;
  tenantId: string;
  userId: string;
  serviceCredentialId: string;
  reviewerCredentialId: string;
  ticketId: string;
  /** A cell row of the first world's tenant that nothing else references. */
  cellId: string;
};

/** Rows that nothing references, so a refusal can only come from the lock and not from a foreign key. */
async function seedVictims(fx: LockFixture, world: World): Promise<Victims> {
  const id = async (text: string, values: unknown[] = []) =>
    (await fx.owner.query<{ id: string }>(text, values)).rows[0]!.id;
  const grantId = await id(
    `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
     VALUES ($1, $2, $3, $4, ARRAY['mcp:read']) RETURNING id`,
    [world.userId, world.tenantId, world.clientId, `https://victim.example.test/${randomUUID()}`]
  );
  const clientId = await seedClient(fx.owner);
  const lonelyUserId = await id("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `victim-${randomUUID()}@example.test`,
  ]);
  const reviewerOwnerId = await id("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `victim-${randomUUID()}@example.test`,
  ]);
  const ownerOfVictimTenant = await id(
    "INSERT INTO exomem_users (email) VALUES ($1) RETURNING id",
    [`victim-${randomUUID()}@example.test`]
  );
  const tenantId = await id("INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id", [
    ownerOfVictimTenant,
  ]);
  const serviceCredentialId = await id(
    `INSERT INTO exomem_cloud_service_credentials (tenant_id, principal, secret_digest, created_by_principal_digest)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [world.tenantId, `service:t${randomBytes(6).toString("hex")}`, randomBytes(32), randomBytes(32)]
  );
  const reviewerTenant = await id(
    "INSERT INTO exomem_tenants (owner_user_id, marketplace_reviewer_purpose) VALUES ($1, true) RETURNING id",
    [reviewerOwnerId]
  );
  const reviewerCredentialId = await id(
    `INSERT INTO exomem_marketplace_reviewer_credentials (
       provider, username_digest, password_hash, owner_user_id, tenant_id, fixture_version,
       fixture_payload_digest, created_by_principal_digest, expires_at
     ) VALUES ('openai', $1, '$argon2id$test', $2, $3, 'sample-v1', $4, $5, now() + interval '1 day')
     RETURNING id`,
    [randomBytes(32), reviewerOwnerId, reviewerTenant, "a".repeat(64), randomBytes(32)]
  );
  const ticketId = await id(
    `INSERT INTO exomem_cloud_download_tickets (family_id, grant_id, path_sha256, expires_at)
     VALUES ($1, $2, $3, now() + interval '15 minutes') RETURNING id`,
    [world.familyId, world.grantId, "0".repeat(64)]
  );
  const cellId = await seedCell(fx.owner, world.tenantId);
  return {
    grantId,
    clientId,
    tenantId,
    userId: lonelyUserId,
    serviceCredentialId,
    reviewerCredentialId,
    ticketId,
    cellId,
  };
}

function attackList(fx: LockFixture, a: World, b: World, v: Victims): Attack[] {
  const q = fx.q;
  const grants = q("exomem_oauth_grants");
  const families = q("exomem_oauth_token_families");
  const access = q("exomem_oauth_access_tokens");
  const refresh = q("exomem_oauth_refresh_tokens");
  const credentials = q("exomem_cloud_service_credentials");
  const clients = q("exomem_oauth_clients");
  const tenants = q("exomem_tenants");
  const users = q("exomem_users");
  const reviewers = q("exomem_marketplace_reviewer_credentials");
  const tickets = q("exomem_cloud_download_tickets");
  const cells = q("exomem_cloud_cells");
  const attacks: Attack[] = [
    {
      name: "re-point a grant's tenant and user by update",
      table: grants,
      text: `UPDATE ${grants} SET tenant_id = $2, user_id = $3 WHERE id = $1`,
      params: [a.grantId, b.tenantId, b.userId],
      guard: true,
    },
    {
      name: "re-point a grant's tenant and user by a conflict action",
      table: grants,
      text: `INSERT INTO ${grants} (id, user_id, tenant_id, client_id, resource, scopes)
             VALUES ($1, $2, $3, $4, 'https://other.example.test/mcp', ARRAY['mcp:read'])
             ON CONFLICT (id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, user_id = EXCLUDED.user_id`,
      params: [a.grantId, b.userId, b.tenantId, a.clientId],
      guard: true,
    },
    {
      name: "overwrite an access token's digest",
      table: access,
      text: `UPDATE ${access} SET access_digest = $2 WHERE id = $1`,
      params: [a.accessTokenId, randomBytes(32)],
      guard: true,
    },
    {
      name: "overwrite a refresh token's digest",
      table: refresh,
      text: `UPDATE ${refresh} SET refresh_digest = $2 WHERE id = $1`,
      params: [a.refreshTokenId, randomBytes(32)],
      guard: true,
    },
    {
      name: "extend an access token's expiry",
      table: access,
      text: `UPDATE ${access} SET expires_at = expires_at + interval '30 days' WHERE id = $1`,
      params: [a.accessTokenId],
      guard: true,
    },
    {
      name: "extend a token family's expiry",
      table: families,
      text: `UPDATE ${families} SET expires_at = expires_at + interval '30 days' WHERE id = $1`,
      params: [a.familyId],
      guard: true,
    },
    {
      name: "extend a refresh token's expiry",
      table: refresh,
      text: `UPDATE ${refresh} SET expires_at = expires_at + interval '30 days' WHERE id = $1`,
      params: [a.refreshTokenId],
      guard: true,
    },
    {
      name: "change a grant's reviewer reference",
      table: grants,
      text: `UPDATE ${grants} SET reviewer_credential_id = $2 WHERE id = $1`,
      params: [a.grantId, v.reviewerCredentialId],
      guard: true,
    },
    {
      name: "clear a grant's revocation time",
      table: grants,
      text: `UPDATE ${grants} SET revoked_at = NULL WHERE id = $1`,
      params: [a.spent.grantId],
      guard: true,
    },
    {
      name: "clear a token family's revocation time",
      table: families,
      text: `UPDATE ${families} SET revoked_at = NULL WHERE id = $1`,
      params: [a.spent.familyId],
      guard: true,
    },
    {
      name: "clear an access token's revocation time",
      table: access,
      text: `UPDATE ${access} SET revoked_at = NULL WHERE id = $1`,
      params: [a.spent.accessTokenId],
      guard: true,
    },
    {
      name: "clear a refresh token's consumption time",
      table: refresh,
      text: `UPDATE ${refresh} SET consumed_at = NULL WHERE id = $1`,
      params: [a.spent.refreshTokenId],
      guard: true,
    },
    {
      name: "clear a service credential's revocation time",
      table: credentials,
      text: `UPDATE ${credentials} SET revoked_at = NULL WHERE id = $1`,
      params: [a.spent.serviceCredentialId],
      guard: true,
    },
    {
      name: "re-point a service credential's tenant",
      table: credentials,
      text: `UPDATE ${credentials} SET tenant_id = $2 WHERE id = $1`,
      params: [a.serviceCredentialId, b.tenantId],
      guard: true,
    },
    {
      name: "overwrite a service credential's digest",
      table: credentials,
      text: `UPDATE ${credentials} SET secret_digest = $2 WHERE id = $1`,
      params: [a.serviceCredentialId, randomBytes(32)],
      guard: true,
    },
    {
      name: "change a tenant's owner",
      table: tenants,
      text: `UPDATE ${tenants} SET owner_user_id = $2 WHERE id = $1`,
      // The owner column is unique, so the new owner must be a user that owns no tenant.
      params: [a.tenantId, v.userId],
      guard: true,
    },
    {
      name: "change a client's identifier",
      table: clients,
      text: `UPDATE ${clients} SET client_id = 'https://attacker.example.test/client.json' WHERE id = $1`,
      params: [a.clientId],
      guard: true,
    },
    {
      // The gateway reaches a cell through its tenant. The victim tenant has no cell, so no unique index answers first.
      name: "re-point a cell to another tenant",
      table: cells,
      text: `UPDATE ${cells} SET tenant_id = $2 WHERE cell_id = $1`,
      params: [v.cellId, v.tenantId],
      guard: true,
    },
    {
      name: "rename a cell",
      table: cells,
      text: `UPDATE ${cells} SET cell_id = $2 WHERE cell_id = $1`,
      params: [v.cellId, randomCellId()],
      guard: true,
    },
    {
      name: "update a download ticket row",
      table: tickets,
      text: `UPDATE ${tickets} SET expires_at = expires_at + interval '30 days' WHERE id = $1`,
      params: [v.ticketId],
      guard: true,
    },
  ];
  const deletions: Array<[string, string, string]> = [
    ["grant", grants, v.grantId],
    ["client", clients, v.clientId],
    ["tenant", tenants, v.tenantId],
    ["user", users, v.userId],
    ["service credential", credentials, v.serviceCredentialId],
    ["reviewer credential", reviewers, v.reviewerCredentialId],
  ];
  for (const [label, table, id] of deletions) {
    attacks.push({
      name: `delete a ${label}`,
      table,
      text: `DELETE FROM ${table} WHERE id = $1`,
      params: [id],
      guard: true,
    });
    attacks.push({
      // PostgreSQL refuses a plain truncate of a referenced table, for every role, before any trigger runs.
      name: `truncate the ${label} table with CASCADE`,
      table,
      text: `TRUNCATE ${table} CASCADE`,
      guard: true,
    });
  }
  // A cell row ends as desired_state 'deleted'; no flow deletes the row.
  attacks.push({
    name: "delete a cell",
    table: cells,
    text: `DELETE FROM ${cells} WHERE cell_id = $1`,
    params: [v.cellId],
    guard: true,
  });
  attacks.push({
    name: "truncate the cell table with CASCADE",
    table: cells,
    text: `TRUNCATE ${cells} CASCADE`,
    guard: true,
  });
  // A cascade from a table that a guarded table references reaches the guarded table's truncate guard.
  for (const referenced of [
    "exomem_oauth_authorization_transactions",
    "exomem_agent_contract_candidates",
  ]) {
    attacks.push({
      name: `truncate ${referenced} with CASCADE`,
      table: grants,
      text: `TRUNCATE ${q(referenced)} CASCADE`,
      guard: true,
    });
  }
  attacks.push({
    name: "create a trigger on a guarded table",
    table: grants,
    text: `CREATE TRIGGER app_probe AFTER INSERT ON ${grants}
           FOR EACH ROW EXECUTE FUNCTION ${q("exomem_refuse_unless_schema_owner")}()`,
  });
  return attacks;
}

async function refusal(
  pool: Pool | PoolClient,
  attack: Attack
): Promise<{ code?: string; message: string }> {
  try {
    await pool.query(attack.text, attack.params);
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message };
  }
  return assert.fail(`${attack.name}: the statement succeeded`);
}

const TABLES_UNDER_ATTACK = [
  "exomem_oauth_grants",
  "exomem_oauth_token_families",
  "exomem_oauth_access_tokens",
  "exomem_oauth_refresh_tokens",
  "exomem_cloud_service_credentials",
  "exomem_oauth_clients",
  "exomem_tenants",
  "exomem_users",
  "exomem_marketplace_reviewer_credentials",
  "exomem_cloud_download_tickets",
  "exomem_cloud_cells",
];

const STATES: LockState[] = ["narrow", "wide"];

for (const state of STATES) {
  describe(
    `The identity lock against the web app's role, ${state} rights`,
    { skip: !databaseUrl },
    () => {
      let fx: LockFixture;
      let a: World;
      let b: World;
      let victims: Victims;

      before(async () => {
        fx = await createLockFixture(state);
        a = await seedWorld(fx.owner);
        b = await seedWorld(fx.owner);
        victims = await seedVictims(fx, a);
      });

      after(async () => {
        await fx?.close();
      });

      async function everyTable(): Promise<string[]> {
        return Promise.all(
          TABLES_UNDER_ATTACK.map((table) => tableSnapshot(fx.owner, fx.q(table)))
        );
      }

      async function runAttacks(session: Pool | PoolClient): Promise<void> {
        const before = await everyTable();
        for (const attack of attackList(fx, a, b, victims)) {
          const result = await refusal(session, attack);
          assert.equal(result.code, "42501", `${attack.name}: ${result.message}`);
          // With every right in hand, only a guard stops the statement, and it says so.
          if (state === "wide" && attack.guard)
            assert.match(result.message, new RegExp(LOCKED), `${attack.name}: ${result.message}`);
        }
        assert.deepEqual(await everyTable(), before, "no refused statement changed a row");
      }

      it("refuses every change of an identity field, every delete and every truncate", async () => {
        await runAttacks(fx.app);
      });

      it("refuses the same list in a session whose temporary tables carry the guarded names", async () => {
        const client = await fx.app.connect();
        try {
          // A temporary table found first in the search path stands in for the real one. The log
          // and the grant table are what the recording function reads and writes; pg_class is what the
          // guard reads to learn the table's owner.
          // The role cannot read the log, so the stand-in names its columns itself.
          await client.query(
            "CREATE TEMP TABLE exomem_cloud_issuance_log (id bigint, credential_kind text, tenant_id uuid, user_id uuid)"
          );
          await client.query(
            `CREATE TEMP TABLE exomem_oauth_grants (LIKE ${fx.q("exomem_oauth_grants")})`
          );
          await client.query("CREATE TEMP TABLE pg_class (oid oid, relowner oid)");
          await client.query(
            `INSERT INTO pg_temp.pg_class
             SELECT c.oid, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
             FROM pg_catalog.pg_class AS c`
          );
          await runAttacks(client);
        } finally {
          client.release();
        }
      });

      it("lets the schema owner make each of the changes", async () => {
        const client = await fx.owner.connect();
        try {
          for (const attack of attackList(fx, a, b, victims)) {
            if (attack.name === "create a trigger on a guarded table") continue;
            await client.query("BEGIN");
            try {
              await client.query(attack.text, attack.params);
            } catch (error) {
              assert.fail(`${attack.name}: the owner was refused: ${(error as Error).message}`);
            } finally {
              await client.query("ROLLBACK");
            }
          }
        } finally {
          client.release();
        }
      });

      it("keeps the three older guards in force for the schema owner, whose own changes the new guards allow", async () => {
        // Each older guard is a BEFORE trigger that binds every role. Each statement below changes a lineage or
        // purpose column on a row that is no candidate's, which the new guards let the owner do.
        const refusals: Array<[string, string, unknown[], RegExp]> = [
          [
            "candidate lineage",
            `UPDATE ${fx.q("exomem_oauth_grants")} SET candidate_id = gen_random_uuid() WHERE id = $1`,
            [a.grantId],
            /candidate OAuth lineage is immutable/,
          ],
          [
            "reviewer purpose",
            `UPDATE ${fx.q("exomem_tenants")} SET marketplace_reviewer_purpose = true WHERE id = $1`,
            [a.tenantId],
            /marketplace reviewer purpose is immutable/,
          ],
          [
            "reviewer credential lineage",
            `UPDATE ${fx.q("exomem_marketplace_reviewer_credentials")} SET assignment_generation = 1 WHERE id = $1`,
            [victims.reviewerCredentialId],
            /reviewer credential lineage is immutable/,
          ],
        ];
        for (const [guard, text, params, message] of refusals) {
          await assert.rejects(fx.owner.query(text, params), message, guard);
        }
      });

      it("refuses a change that a trigger of the owner's slips in, because the guard reads the stored row", async () => {
        // A BEFORE trigger runs as the invoking role and can rewrite the row after the statement's
        // column rights were checked. The update below names only updated_at.
        await fx.owner.query(
          `CREATE FUNCTION ${fx.q("test_retarget_grant")}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN NEW.tenant_id := '${b.tenantId}'::uuid; RETURN NEW; END $$`
        );
        await fx.owner.query(
          `GRANT EXECUTE ON FUNCTION ${fx.q("test_retarget_grant")}() TO substrate_app`
        );
        await fx.owner.query(
          `CREATE TRIGGER aaa_retarget BEFORE UPDATE ON ${fx.q("exomem_oauth_grants")}
         FOR EACH ROW EXECUTE FUNCTION ${fx.q("test_retarget_grant")}()`
        );
        try {
          const before = await tableSnapshot(fx.owner, fx.q("exomem_oauth_grants"));
          await assert.rejects(
            fx.app.query(
              `UPDATE ${fx.q("exomem_oauth_grants")} SET updated_at = now() WHERE id = $1`,
              [a.grantId]
            ),
            (error: Error) => error.message.includes(LOCKED)
          );
          assert.equal(await tableSnapshot(fx.owner, fx.q("exomem_oauth_grants")), before);
        } finally {
          await fx.owner.query(`DROP TRIGGER aaa_retarget ON ${fx.q("exomem_oauth_grants")}`);
          await fx.owner.query(`DROP FUNCTION ${fx.q("test_retarget_grant")}()`);
        }
      });

      // In the narrow state the role holds no delete right on reviewer credentials, so no action runs.
      it(
        "keeps the grant's guard in force when the foreign-key action runs, not only the table's own delete guard",
        { skip: state === "narrow" },
        async () => {
          // A foreign-key action runs as the table owner, but the grant's guard is queued and fires as
          // the role that ran the statement. The reviewer credential's own delete guard is off, so the
          // grant's guard alone must refuse.
          const credential = victims.reviewerCredentialId;
          await fx.owner.query(
            `UPDATE ${fx.q("exomem_oauth_grants")} SET reviewer_credential_id = $2 WHERE id = $1`,
            [victims.grantId, credential]
          );
          await fx.owner.query(
            `ALTER TABLE ${fx.q("exomem_marketplace_reviewer_credentials")}
         DISABLE TRIGGER exomem_marketplace_reviewer_credentials_delete_lock`
          );
          try {
            await assert.rejects(
              fx.app.query(
                `DELETE FROM ${fx.q("exomem_marketplace_reviewer_credentials")} WHERE id = $1`,
                [credential]
              ),
              (error: Error) =>
                error.message.includes(LOCKED) && error.message.includes("exomem_oauth_grants")
            );
            const kept = await fx.owner.query(
              `SELECT (SELECT count(*) FROM ${fx.q("exomem_marketplace_reviewer_credentials")} WHERE id = $1)::int AS credentials,
                  (SELECT reviewer_credential_id FROM ${fx.q("exomem_oauth_grants")} WHERE id = $2) AS reference`,
              [credential, victims.grantId]
            );
            assert.deepEqual(kept.rows[0], { credentials: 1, reference: credential });
          } finally {
            await fx.owner.query(
              `ALTER TABLE ${fx.q("exomem_marketplace_reviewer_credentials")}
           ENABLE TRIGGER exomem_marketplace_reviewer_credentials_delete_lock`
            );
            await fx.owner.query(
              `UPDATE ${fx.q("exomem_oauth_grants")} SET reviewer_credential_id = NULL WHERE id = $1`,
              [victims.grantId]
            );
          }
        }
      );

      it("refuses a ticket row that names another tenant's family with the web app's own grant; with the guard off the gateway admits it and the record names the victim", async () => {
        const tickets = fx.q("exomem_cloud_download_tickets");
        const insert = `INSERT INTO ${tickets} (family_id, grant_id, path_sha256, expires_at)
                        VALUES ($1, $2, $3, now() + interval '15 minutes') RETURNING id`;
        // The gateway looks a ticket up by its family, path digest and expiry; it never reads the grant.
        const gatewayFinds = async (path: string) =>
          (
            await fx.gateway.query<{ count: number }>(
              `SELECT count(*)::int AS count FROM ${tickets} WHERE family_id = $1 AND path_sha256 = $2`,
              [b.familyId, path]
            )
          ).rows[0]!.count;

        const refusedPath = randomBytes(32).toString("hex");
        await assert.rejects(
          fx.app.query(insert, [b.familyId, a.grantId, refusedPath]),
          (error: Error & { code?: string }) =>
            error.code === "42501" && error.message.includes(LOCKED)
        );
        assert.equal(await gatewayFinds(refusedPath), 0, "no row for the gateway to find");

        // Control: with the guard off, the same insert goes through and the gateway finds the row.
        // The record takes the tenant and the user from the family's grant, not from the row's.
        const controlPath = randomBytes(32).toString("hex");
        const guard = "exomem_cloud_download_tickets_grant_match";
        await fx.owner.query(`ALTER TABLE ${tickets} DISABLE TRIGGER ${guard}`);
        try {
          const inserted = await fx.app.query<{ id: string }>(insert, [
            b.familyId,
            a.grantId,
            controlPath,
          ]);
          assert.equal(
            await gatewayFinds(controlPath),
            1,
            "the control row is found by the gateway"
          );
          const record = await fx.owner.query(
            `SELECT tenant_id, user_id, grant_id, database_role FROM ${fx.q("exomem_cloud_issuance_log")}
             WHERE credential_kind = 'download_ticket' AND credential_id = $1`,
            [inserted.rows[0]!.id]
          );
          assert.deepEqual(record.rows, [
            {
              tenant_id: b.tenantId,
              user_id: b.userId,
              grant_id: b.grantId,
              database_role: "substrate_app",
            },
          ]);
        } finally {
          await fx.owner.query(`ALTER TABLE ${tickets} ENABLE TRIGGER ${guard}`);
          await fx.owner.query(`DELETE FROM ${tickets} WHERE path_sha256 = $1`, [controlPath]);
        }
      });

      // In the narrow state the role holds no update right on a cell's tenant, so the grants script refuses first.
      it(
        "moves a cell to another tenant only when its guard is off, and the gateway then finds it under that tenant",
        { skip: state === "narrow" },
        async () => {
          const cells = fx.q("exomem_cloud_cells");
          const move = `UPDATE ${cells} SET tenant_id = $2 WHERE cell_id = $1`;
          await assert.rejects(
            fx.app.query(move, [victims.cellId, victims.tenantId]),
            (error: Error) => error.message.includes(LOCKED)
          );
          const guard = "exomem_cloud_cells_identity_lock";
          await fx.owner.query(`ALTER TABLE ${cells} DISABLE TRIGGER ${guard}`);
          try {
            await fx.app.query(move, [victims.cellId, victims.tenantId]);
            const found = await fx.gateway.query<{ cell_id: string }>(
              `SELECT cell_id FROM ${cells} WHERE tenant_id = $1 AND desired_state <> 'deleted'`,
              [victims.tenantId]
            );
            assert.deepEqual(
              found.rows,
              [{ cell_id: victims.cellId }],
              "the control move reached the gateway's lookup"
            );
          } finally {
            await fx.owner.query(`ALTER TABLE ${cells} ENABLE TRIGGER ${guard}`);
            await fx.owner.query(`UPDATE ${cells} SET tenant_id = $2 WHERE cell_id = $1`, [
              victims.cellId,
              a.tenantId,
            ]);
          }
        }
      );

      it("still lets the legitimate foreign-key actions run: a deleted transaction that a grant names, and a family with tokens", async () => {
        const world = await seedWorld(fx.owner);
        const transaction = await fx.owner.query<{ id: string }>(
          `INSERT INTO exomem_oauth_authorization_transactions (
           transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
           pkce_challenge, expires_at, state_envelope, form_nonce_digest, continuation_binding
         ) VALUES ($1, $2, 'https://client.example.test/callback', 'https://gateway.example.test/mcp',
                   ARRAY['mcp:read'], $3, 'challenge', now() + interval '10 minutes', '{}'::jsonb, $4, $5)
         RETURNING id`,
          [randomBytes(32), world.clientId, randomBytes(32), randomBytes(32), randomBytes(32)]
        );
        await fx.owner.query(
          `UPDATE exomem_oauth_grants SET authorization_transaction_id = $2 WHERE id = $1`,
          [world.grantId, transaction.rows[0]!.id]
        );
        await fx.app.query(`DELETE FROM exomem_oauth_authorization_transactions WHERE id = $1`, [
          transaction.rows[0]!.id,
        ]);
        const grant = await fx.owner.query(
          "SELECT authorization_transaction_id FROM exomem_oauth_grants WHERE id = $1",
          [world.grantId]
        );
        assert.equal(grant.rows[0]!.authorization_transaction_id, null);

        await fx.app.query(`DELETE FROM exomem_oauth_token_families WHERE id = $1`, [
          world.familyId,
        ]);
        const tokens = await fx.owner.query(
          `SELECT (SELECT count(*) FROM exomem_oauth_access_tokens WHERE family_id = $1)::int AS access,
                (SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE family_id = $1)::int AS refresh`,
          [world.familyId]
        );
        assert.deepEqual(tokens.rows[0], { access: 0, refresh: 0 });
      });

      it("lets an update keep a revocation time that is already set, and change what the flows change", async () => {
        await fx.app.query(`UPDATE exomem_oauth_grants SET revoked_at = revoked_at WHERE id = $1`, [
          a.spent.grantId,
        ]);
        await fx.app.query(
          `UPDATE exomem_oauth_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`,
          [b.grantId]
        );
        const revoked = await fx.owner.query(
          "SELECT revoked_at IS NOT NULL AS revoked FROM exomem_oauth_grants WHERE id = $1",
          [b.grantId]
        );
        assert.equal(revoked.rows[0]!.revoked, true);
      });

      it("runs the Home mint's grant upsert without firing a trigger of this change", async () => {
        const grant = await fx.owner.query<{ resource: string }>(
          "SELECT resource FROM exomem_oauth_grants WHERE id = $1",
          [a.grantId]
        );
        const client = await fx.app.connect();
        try {
          await client.query("BEGIN");
          const plan = await client.query<{ "QUERY PLAN": string }>(
            `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
           INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes, refresh_allowed)
           VALUES ($1, $2, $3, $4, ARRAY['mcp:read'], false)
           ON CONFLICT (user_id, tenant_id, client_id, resource) WHERE revoked_at IS NULL
           DO UPDATE SET updated_at = now()`,
            [a.userId, a.tenantId, a.clientId, grant.rows[0]!.resource]
          );
          const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
          assert.match(text, /Conflict Resolution: UPDATE/, "the upsert took its update branch");
          assert.doesNotMatch(
            text,
            /Trigger \S*(identity_lock|delete_lock|truncate_lock|issuance_record|update_lock)/,
            "no trigger of this change ran for the upsert"
          );
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      });
    }
  );
}

describe("The migration that pins search paths", { skip: !databaseUrl }, () => {
  let fx: LockFixture;
  const NO_GRANTS = "/nonexistent/exomem-cloud-grants.sql";

  before(async () => {
    fx = await createLockFixture("narrow", { migrate: false });
  });

  after(async () => {
    await fx?.close();
  });

  it("fails and applies nothing when the path holds a schema that another role owns, and names it with its owner", async () => {
    const rogue = `rogue_${randomUUID().replaceAll("-", "")}`;
    await fx.admin.query(`CREATE SCHEMA "${rogue}" AUTHORIZATION substrate_app`);
    // PostgreSQL leaves a schema off a role's effective path unless the role holds usage on it,
    // so the owner of the schema grants it, as an attacker would to make the schema resolve.
    await fx.admin.query(`GRANT USAGE ON SCHEMA "${rogue}" TO substrate_owner`);
    try {
      const url = new URL(fx.roleUrl("substrate_owner"));
      url.searchParams.set("options", `-c search_path=${fx.schema},${rogue},public`);
      await assert.rejects(
        applyMigrations({ databaseUrl: url.toString(), grantsFile: NO_GRANTS }),
        (error: Error) =>
          error.message.includes(rogue) && error.message.includes("owned by substrate_app")
      );
      const tables = await fx.owner.query<{ releases: string | null }>(
        "SELECT to_regclass('schema_releases') AS releases"
      );
      assert.equal(tables.rows[0]!.releases, null, "the migration rolled back");

      // Control: the same database migrates once the schema is off the path.
      await applyMigrations({ databaseUrl: fx.roleUrl("substrate_owner"), grantsFile: NO_GRANTS });
      const applied = await fx.owner.query<{ releases: string | null }>(
        "SELECT to_regclass('schema_releases') AS releases"
      );
      assert.notEqual(applied.rows[0]!.releases, null);
    } finally {
      await fx.admin.query(`DROP SCHEMA IF EXISTS "${rogue}" CASCADE`);
    }
  });
});
