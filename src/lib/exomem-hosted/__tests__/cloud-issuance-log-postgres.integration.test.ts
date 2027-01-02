import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { __setExomemSqlForTests, type ExomemSql } from "../db";
import { pruneIssuanceState } from "../issuance-maintenance";
import {
  createLockFixture,
  randomCellId,
  seedWorld,
  tableSnapshot,
  waitForWaiter,
  type LockFixture,
  type LockState,
  type World,
} from "./identity-lock-fixture";

// The issuance log (design D3) as the real roles. Each state is the same as in the lock suite:
// narrow is what the grants script gives, wide adds every right on every table.

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const LOCKED = "EXOMEM_ROW_LOCKED";
const STATES: LockState[] = ["narrow", "wide"];

function tagged(pool: Pool): ExomemSql {
  return async (strings, ...values) => {
    let text = strings[0]!;
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await pool.query(text, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount ?? 0 };
  };
}

for (const state of STATES) {
  describe(
    `The issuance log against the service roles, ${state} rights`,
    { skip: !databaseUrl },
    () => {
      let fx: LockFixture;
      let world: World;

      before(async () => {
        fx = await createLockFixture(state);
        world = await seedWorld(fx.owner);
      });

      after(async () => {
        await fx?.close();
      });

      const log = () => fx.q("exomem_cloud_issuance_log");
      const accessInsert = (digest: Buffer) => ({
        text: `INSERT INTO ${fx.q("exomem_oauth_access_tokens")}
               (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at)
             VALUES ($1, $2, $3, $4, 'https://gateway.example.test/mcp', ARRAY['mcp:read'],
                     now() + interval '1 hour') RETURNING id`,
        params: [digest, world.grantId, world.familyId, world.clientId],
      });
      const recordsFor = async (credentialId: string) =>
        (
          await fx.owner.query(
            `SELECT credential_kind, tenant_id, user_id, grant_id, family_id, client_id, database_role, backfilled
           FROM ${log()} WHERE credential_id = $1`,
            [credentialId]
          )
        ).rows;

      it("writes one record for a credential that the web app's role inserts, naming the role that connected", async () => {
        const digest = randomBytes(32);
        const insert = accessInsert(digest);
        const { rows } = await fx.app.query(insert.text, insert.params);
        assert.deepEqual(await recordsFor(rows[0].id), [
          {
            credential_kind: "access_token",
            tenant_id: world.tenantId,
            user_id: world.userId,
            grant_id: world.grantId,
            family_id: world.familyId,
            client_id: world.clientId,
            database_role: "substrate_app",
            backfilled: false,
          },
        ]);
      });

      it("records a browser session that the web app's role inserts, with its person, its memory and its expiry, and keeps the record when the session is revoked and deleted", async () => {
        const sessions = fx.q("exomem_sessions");
        const { rows } = await fx.app.query<{ id: string }>(
          `INSERT INTO ${sessions} (user_id, tenant_id, session_digest, csrf_digest, expires_at)
           VALUES ($1, $2, $3, $4, now() + interval '7 days') RETURNING id`,
          [world.userId, world.tenantId, randomBytes(32), randomBytes(32)]
        );
        const sessionId = rows[0]!.id;
        const record = async () =>
          (
            await fx.owner.query(
              `SELECT record.credential_kind, record.tenant_id, record.user_id, record.grant_id,
                      record.database_role, record.backfilled,
                      record.expires_at BETWEEN now() + interval '6 days' AND now() + interval '8 days' AS week
               FROM ${log()} AS record WHERE record.credential_id = $1`,
              [sessionId]
            )
          ).rows;
        const expected = [
          {
            credential_kind: "browser_session",
            tenant_id: world.tenantId,
            user_id: world.userId,
            grant_id: null,
            database_role: "substrate_app",
            backfilled: false,
            week: true,
          },
        ];
        assert.deepEqual(await record(), expected);
        // The flows' own statements: a check, a miss and a revocation still pass the guard.
        await fx.app.query(
          `UPDATE ${sessions} SET factor_checked_at = now(), auth_methods = ARRAY['email_code'],
             factor_check_misses = factor_check_misses + 1, sign_in_check_used_at = now() WHERE id = $1`,
          [sessionId]
        );
        await fx.app.query(`UPDATE ${sessions} SET revoked_at = now() WHERE id = $1`, [sessionId]);
        await fx.app.query(`DELETE FROM ${sessions} WHERE id = $1`, [sessionId]);
        assert.deepEqual(await record(), expected);
      });

      it("writes no record for a transaction that rolls back, and two for a row that is deleted and inserted again", async () => {
        const countRecords = async () =>
          Number((await fx.owner.query(`SELECT count(*) FROM ${log()}`)).rows[0].count);
        const recordsBefore = await countRecords();
        const client = await fx.app.connect();
        try {
          await client.query("BEGIN");
          const insert = accessInsert(randomBytes(32));
          await client.query(insert.text, insert.params);
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
        assert.equal(await countRecords(), recordsBefore);

        const digest = randomBytes(32);
        const first = accessInsert(digest);
        const one = await fx.app.query(first.text, first.params);
        await fx.app.query(`DELETE FROM ${fx.q("exomem_oauth_access_tokens")} WHERE id = $1`, [
          one.rows[0].id,
        ]);
        const two = await fx.app.query(first.text, first.params);
        assert.notEqual(one.rows[0].id, two.rows[0].id);
        assert.equal(
          await countRecords(),
          recordsBefore + 2,
          "each insert is a record; the delete removes none"
        );
      });

      it("still records in the real log when temporary tables carry the names of the log and the grant table", async () => {
        const client = await fx.app.connect();
        try {
          // The role cannot read the log, so the stand-in names its columns itself.
          await client.query(
            `CREATE TEMP TABLE exomem_cloud_issuance_log (
             credential_kind text, credential_id uuid, grant_id uuid, family_id uuid, client_id uuid,
             tenant_id uuid, user_id uuid, expires_at timestamptz, database_role text,
             id bigint, recorded_at timestamptz, backfilled boolean)`
          );
          await client.query(
            `CREATE TEMP TABLE exomem_oauth_grants (LIKE ${fx.q("exomem_oauth_grants")})`
          );
          await client.query(`CREATE TEMP TABLE exomem_tenants (LIKE ${fx.q("exomem_tenants")})`);
          const insert = accessInsert(randomBytes(32));
          const { rows } = await client.query(insert.text, insert.params);
          const real = await recordsFor(rows[0].id);
          assert.equal(real.length, 1, "the record is in the real log");
          assert.equal(real[0].user_id, world.userId, "its account comes from the real grant");
          const shadow = await client.query(
            "SELECT count(*)::int AS count FROM pg_temp.exomem_cloud_issuance_log"
          );
          assert.equal(shadow.rows[0].count, 0, "the temporary table holds nothing");
        } finally {
          client.release();
        }
      });

      it("refuses an insert, update, delete or truncate on the log from the web app, the gateway and the controller", async () => {
        const before = await tableSnapshot(fx.owner, log());
        for (const [role, pool] of [
          ["substrate_app", fx.app],
          ["exomem_gateway", fx.gateway],
          ["exomem_cellctl", fx.cellctl],
        ] as const) {
          const statements = [
            `INSERT INTO ${log()} (credential_kind, credential_id, tenant_id, user_id, database_role)
           VALUES ('access_token', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'forged')`,
            `UPDATE ${log()} SET tenant_id = gen_random_uuid()`,
            `DELETE FROM ${log()}`,
            `TRUNCATE ${log()}`,
          ];
          for (const statement of statements) {
            await assert.rejects(pool.query(statement), (error: Error & { code?: string }) => {
              assert.equal(error.code, "42501", `${role}: ${statement}: ${error.message}`);
              if (state === "wide" && role === "substrate_app")
                assert.match(error.message, new RegExp(LOCKED), `${role}: ${error.message}`);
              return true;
            });
          }
        }
        assert.equal(await tableSnapshot(fx.owner, log()), before);
      });

      it("refuses to drop or disable a recording trigger, to add a trigger on the log, to replace the function and to switch off triggers", async () => {
        const before = await tableSnapshot(fx.owner, log());
        for (const pool of [fx.app, fx.gateway, fx.cellctl]) {
          for (const statement of [
            `DROP TRIGGER exomem_oauth_access_tokens_issuance_record ON ${fx.q("exomem_oauth_access_tokens")}`,
            `ALTER TABLE ${fx.q("exomem_oauth_access_tokens")} DISABLE TRIGGER exomem_oauth_access_tokens_issuance_record`,
            `ALTER TABLE ${fx.q("exomem_oauth_access_tokens")} DISABLE TRIGGER ALL`,
            `CREATE TRIGGER probe AFTER INSERT ON ${log()} FOR EACH ROW EXECUTE FUNCTION ${fx.q("exomem_refuse_unless_schema_owner")}()`,
            `CREATE OR REPLACE FUNCTION ${fx.q("exomem_record_issuance")}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`,
            "SET session_replication_role = replica",
          ]) {
            await assert.rejects(pool.query(statement), (error: Error & { code?: string }) => {
              assert.equal(error.code, "42501", `${statement}: ${error.message}`);
              return true;
            });
          }
        }
        assert.equal(await tableSnapshot(fx.owner, log()), before);
      });

      it("refuses every service role, and the audit role, a trigger on its own table that runs the recording function", async () => {
        const before = await tableSnapshot(fx.owner, log());
        for (const pool of [fx.app, fx.gateway, fx.cellctl, fx.audit]) {
          const client = await pool.connect();
          try {
            await client.query(
              "CREATE TEMP TABLE forged (id uuid, grant_id uuid, family_id uuid, client_id uuid, expires_at timestamptz)"
            );
            await assert.rejects(
              client.query(
                `CREATE TRIGGER forge AFTER INSERT ON forged FOR EACH ROW
               EXECUTE FUNCTION ${fx.q("exomem_record_issuance")}('access_token')`
              ),
              (error: Error & { code?: string }) => error.code === "42501"
            );
          } finally {
            client.release();
          }
        }
        assert.equal(await tableSnapshot(fx.owner, log()), before, "the log gained no record");
      });

      it("fails a credential insert, and leaves no row, when the log cannot take its record", async () => {
        await fx.owner.query(`ALTER TABLE ${log()} RENAME TO exomem_cloud_issuance_log_moved`);
        try {
          const insert = accessInsert(randomBytes(32));
          const digest = insert.params[0] as Buffer;
          await assert.rejects(fx.app.query(insert.text, insert.params));
          const kept = await fx.owner.query(
            `SELECT count(*)::int AS count FROM ${fx.q("exomem_oauth_access_tokens")} WHERE access_digest = $1`,
            [digest]
          );
          assert.equal(kept.rows[0].count, 0);
        } finally {
          await fx.owner.query(
            `ALTER TABLE ${fx.q("exomem_cloud_issuance_log_moved")} RENAME TO exomem_cloud_issuance_log`
          );
        }
      });

      it("lets only the web app's role run the prune, and the prune deletes only records that expired 90 days ago", async () => {
        for (const pool of [fx.gateway, fx.cellctl, fx.audit]) {
          await assert.rejects(
            pool.query(`SELECT ${fx.q("exomem_prune_issuance_log")}()`),
            (error: Error & { code?: string }) => error.code === "42501"
          );
        }
        const stale = async (expiresAt: string | null) =>
          (
            await fx.owner.query<{ id: string }>(
              `INSERT INTO ${log()} (credential_kind, credential_id, tenant_id, user_id, expires_at, database_role)
             VALUES ('access_token', gen_random_uuid(), $1, $2, ${expiresAt ?? "NULL"}, 'substrate_owner') RETURNING id`,
              [world.tenantId, world.userId]
            )
          ).rows[0]!.id;
        const old = await stale("now() - interval '91 days'");
        const recent = await stale("now() - interval '89 days'");
        const none = await stale(null);
        const deleted = await fx.app.query(
          `SELECT ${fx.q("exomem_prune_issuance_log")}() AS deleted`
        );
        assert.equal(deleted.rows[0].deleted >= 1, true);
        const left = await fx.owner.query<{ id: string }>(
          `SELECT id FROM ${log()} WHERE id = ANY($1::bigint[]) ORDER BY id`,
          [[old, recent, none]]
        );
        assert.deepEqual(
          left.rows.map((row) => row.id),
          [recent, none].sort((x, y) => Number(x) - Number(y)),
          "the record that expired 91 days ago is gone; a recent one and one without an expiry stay"
        );
      });

      // A service credential has no expiry, so its record takes the time the credential ends.
      const serviceCredentials = () => fx.q("exomem_cloud_service_credentials");
      const addServiceCredential = async () =>
        (
          await fx.owner.query<{ id: string }>(
            `INSERT INTO ${serviceCredentials()}
               (tenant_id, principal, secret_digest, created_by_principal_digest)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [
              world.tenantId,
              `service:t${randomBytes(6).toString("hex")}`,
              randomBytes(32),
              randomBytes(32),
            ]
          )
        ).rows[0]!.id;
      const recordEnd = async (credentialId: string) =>
        (
          await fx.owner.query<{ open: boolean; at_now: boolean }>(
            `SELECT expires_at IS NULL AS open,
                    coalesce(expires_at > now() - interval '1 minute' AND expires_at <= now(), false) AS at_now
             FROM ${log()} WHERE credential_kind = 'service_credential' AND credential_id = $1`,
            [credentialId]
          )
        ).rows[0];

      it("ends a service credential's record at the database clock when the web app's role revokes it, whatever revoked_at says", async () => {
        const live = await addServiceCredential();
        const revoked = await addServiceCredential();
        assert.deepEqual(await recordEnd(live), { open: true, at_now: false });
        await fx.app.query(
          `UPDATE ${serviceCredentials()}
           SET revoked_at = now() - interval '200 days', revoked_by_principal_digest = $2 WHERE id = $1`,
          [revoked, randomBytes(32)]
        );
        assert.deepEqual(
          await recordEnd(revoked),
          { open: false, at_now: true },
          "a backdated revoked_at does not bring the prune forward"
        );
        assert.deepEqual(
          await recordEnd(live),
          { open: true, at_now: false },
          "a live one stays open"
        );
      });

      it("ends a service credential's record when the schema owner deletes its row", async () => {
        const credential = await addServiceCredential();
        await fx.owner.query(`DELETE FROM ${serviceCredentials()} WHERE id = $1`, [credential]);
        assert.deepEqual(await recordEnd(credential), { open: false, at_now: true });
      });

      it("prunes a revoked service credential's record 90 days after the revocation, and keeps a live one's", async () => {
        const live = await addServiceCredential();
        const revoked = await addServiceCredential();
        await fx.app.query(
          `UPDATE ${serviceCredentials()} SET revoked_at = now(), revoked_by_principal_digest = $2 WHERE id = $1`,
          [revoked, randomBytes(32)]
        );
        const pruneAsApp = () =>
          fx.app.query(`SELECT ${fx.q("exomem_prune_issuance_log")}() AS deleted`);
        const kept = async () =>
          (
            await fx.owner.query<{ credential_id: string }>(
              `SELECT credential_id FROM ${log()} WHERE credential_id = ANY($1::uuid[])`,
              [[live, revoked]]
            )
          ).rows
            .map((row) => row.credential_id)
            .sort();
        await pruneAsApp();
        assert.deepEqual(await kept(), [live, revoked].sort(), "90 days have not passed");
        // The test cannot wait 90 days, so the owner moves the recorded end back.
        await fx.owner.query(
          `UPDATE ${log()} SET expires_at = now() - interval '91 days'
           WHERE credential_kind = 'service_credential' AND credential_id = $1`,
          [revoked]
        );
        await pruneAsApp();
        assert.deepEqual(
          await kept(),
          [live],
          "the revoked one's record is gone; the live one's stays"
        );
      });

      // A cell that ends revokes the tenant's service credentials in the same statement, so a
      // release that does not know the rule, or a rollback, still ends them. Only the web app's role
      // sets a cell's desired state, so these run as it.
      const cells = () => fx.q("exomem_cloud_cells");
      const credentialState = async (credentialId: string) =>
        (
          await fx.owner.query<{
            revoked: boolean;
            at_clock: boolean;
            no_operator: boolean;
            at: string | null;
          }>(
            `SELECT revoked_at IS NOT NULL AS revoked, coalesce(revoked_at <= now(), false) AS at_clock,
                    revoked_by_principal_digest IS NULL AS no_operator, revoked_at::text AS at
             FROM ${serviceCredentials()} WHERE id = $1`,
            [credentialId]
          )
        ).rows[0]!;

      it("revokes a tenant's live service credentials at the database clock, and ends their records, when the web app's role sets its cell to deleted", async () => {
        const gone = await seedWorld(fx.owner);
        const kept = await seedWorld(fx.owner);
        const goneCell = gone.cellId;
        const spentBefore = await credentialState(gone.spent.serviceCredentialId);
        assert.deepEqual(await recordEnd(gone.serviceCredentialId), { open: true, at_now: false });

        await fx.app.query(`UPDATE ${cells()} SET desired_state = 'stopped' WHERE cell_id = $1`, [
          goneCell,
        ]);
        assert.equal(
          (await credentialState(gone.serviceCredentialId)).revoked,
          false,
          "a cell that only stops keeps its tenant's credentials"
        );

        await fx.app.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
          goneCell,
        ]);
        const revoked = await credentialState(gone.serviceCredentialId);
        assert.deepEqual(
          {
            revoked: revoked.revoked,
            at_clock: revoked.at_clock,
            no_operator: revoked.no_operator,
          },
          { revoked: true, at_clock: true, no_operator: true }
        );
        assert.deepEqual(await recordEnd(gone.serviceCredentialId), { open: false, at_now: true });
        assert.deepEqual(
          await credentialState(gone.spent.serviceCredentialId),
          spentBefore,
          "a credential that was already revoked keeps its time and its revoking principal"
        );
        assert.equal((await credentialState(kept.serviceCredentialId)).revoked, false);
        assert.deepEqual(await recordEnd(kept.serviceCredentialId), { open: true, at_now: false });

        await fx.app.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
          goneCell,
        ]);
        assert.deepEqual(
          await credentialState(gone.serviceCredentialId),
          revoked,
          "a second update changes nothing"
        );
      });

      it("leaves a re-admitted tenant's credentials alone when its old deleted cell row goes, and revokes them when the schema owner deletes its live cell row", async () => {
        const world = await seedWorld(fx.owner);
        const oldCell = randomCellId();
        await fx.owner.query(
          `INSERT INTO ${cells()} (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'deleted')`,
          [oldCell, world.tenantId]
        );
        const liveCell = world.cellId;
        await fx.owner.query(`DELETE FROM ${cells()} WHERE cell_id = $1`, [oldCell]);
        assert.equal((await credentialState(world.serviceCredentialId)).revoked, false);
        await fx.owner.query(`DELETE FROM ${cells()} WHERE cell_id = $1`, [liveCell]);
        assert.equal((await credentialState(world.serviceCredentialId)).revoked, true);
        assert.deepEqual(await recordEnd(world.serviceCredentialId), { open: false, at_now: true });
      });

      // A re-key holds two cells that are not deleted for one tenant, and its cutover deletes the
      // old cell while the new one serves. The credentials end only with the last of them.
      it("keeps a tenant's service credentials through a re-key's cutover, and revokes them when the new cell is deleted", async () => {
        const world = await seedWorld(fx.owner);
        const oldCell = world.cellId;
        const newCell = randomCellId();
        const rekey = await fx.owner.connect();
        try {
          await rekey.query("BEGIN");
          await rekey.query(
            `UPDATE ${cells()} SET desired_state = 'read_only', rekey_prior_state = 'running',
                    rekey_new_cell_id = $2, rekey_retry_at = now() + interval '15 minutes'
             WHERE cell_id = $1`,
            [oldCell, newCell]
          );
          await rekey.query(
            `INSERT INTO ${cells()} (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'stopped')`,
            [newCell, world.tenantId]
          );
          await rekey.query("COMMIT");
        } catch (error) {
          await rekey.query("ROLLBACK");
          throw error;
        } finally {
          rekey.release();
        }

        const cutover = await fx.app.connect();
        try {
          await cutover.query("BEGIN");
          await cutover.query(`UPDATE ${cells()} SET desired_state = 'running' WHERE cell_id = $1`, [
            newCell,
          ]);
          await cutover.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
            oldCell,
          ]);
          await cutover.query("COMMIT");
        } catch (error) {
          await cutover.query("ROLLBACK");
          throw error;
        } finally {
          cutover.release();
        }
        assert.equal(
          (await credentialState(world.serviceCredentialId)).revoked,
          false,
          "the cutover keeps the credential that the new cell serves"
        );
        assert.deepEqual(await recordEnd(world.serviceCredentialId), { open: true, at_now: false });

        await fx.app.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
          newCell,
        ]);
        const revoked = await credentialState(world.serviceCredentialId);
        assert.deepEqual(
          { revoked: revoked.revoked, at_clock: revoked.at_clock, no_operator: revoked.no_operator },
          { revoked: true, at_clock: true, no_operator: true }
        );
        assert.deepEqual(await recordEnd(world.serviceCredentialId), { open: false, at_now: true });
      });

      it("refuses cell deletion in a transaction with a fixed snapshot", async () => {
        const world = await seedWorld(fx.owner);
        const transaction = await fx.app.connect();
        try {
          await transaction.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
          await assert.rejects(
            transaction.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
              world.cellId,
            ]),
            { code: "0A000", message: /must use READ COMMITTED/ }
          );
        } finally {
          await transaction.query("ROLLBACK");
          transaction.release();
        }
        assert.equal((await credentialState(world.serviceCredentialId)).revoked, false);
        const state = await fx.owner.query(`SELECT desired_state FROM ${cells()} WHERE cell_id = $1`, [
          world.cellId,
        ]);
        assert.equal(state.rows[0]?.desired_state, "running");
      });

      // A service credential is inserted only for a tenant with a live cell, and the insert locks
      // that cell's row. These run as the web app's role, which mints credentials. Each connection
      // has a statement timeout, so a lock that waits for the wrong thing fails the test.
      const NO_LIVE_CELL = {
        code: "23503",
        constraint: "exomem_cloud_service_credentials_live_cell",
      };
      const mintSql = () => `INSERT INTO ${serviceCredentials()}
                         (tenant_id, principal, secret_digest, created_by_principal_digest)
                       VALUES ($1, $2, $3, $4) RETURNING id`;
      const mintValues = (tenantId: string) => [
        tenantId,
        `service:t${randomBytes(6).toString("hex")}`,
        randomBytes(32),
        randomBytes(32),
      ];
      const credentialCount = async (tenantId: string) =>
        (
          await fx.owner.query<{ count: number }>(
            `SELECT count(*)::integer AS count FROM ${serviceCredentials()} WHERE tenant_id = $1`,
            [tenantId]
          )
        ).rows[0]!.count;
      const sessions = async () => {
        const [mint, deletion] = [await fx.app.connect(), await fx.app.connect()];
        for (const session of [mint, deletion])
          await session.query("SET statement_timeout = 10000");
        return {
          mint,
          deletion,
          // The pool destroys a connection that carries a changed setting and maybe an open transaction.
          close: () => {
            mint.release(true);
            deletion.release(true);
          },
        };
      };
      // The caller keeps the promise to await it later, and a rejection that comes first is not "unhandled".
      const pending = <T>(promise: Promise<T>): Promise<T> => {
        promise.catch(() => undefined);
        return promise;
      };

      it("refuses a service credential for a tenant whose only cell is deleted", async () => {
        const gone = await seedWorld(fx.owner);
        await fx.app.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
          gone.cellId,
        ]);
        const before = await credentialCount(gone.tenantId);
        await assert.rejects(fx.app.query(mintSql(), mintValues(gone.tenantId)), NO_LIVE_CELL);
        assert.equal(await credentialCount(gone.tenantId), before);
      });

      it("revokes a credential that is inserted while a deletion of its tenant's cell waits for the insert", async () => {
        const target = await seedWorld(fx.owner);
        const { mint, deletion, close } = await sessions();
        try {
          await mint.query("BEGIN");
          const minted = await mint.query<{ id: string }>(mintSql(), mintValues(target.tenantId));
          const deleting = pending(
            deletion.query(`UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`, [
              target.cellId,
            ])
          );
          await waitForWaiter(fx.owner, mint);
          await mint.query("COMMIT");
          await deleting;
          const id = minted.rows[0]!.id;
          const state = await credentialState(id);
          assert.deepEqual(
            { revoked: state.revoked, at_clock: state.at_clock, no_operator: state.no_operator },
            { revoked: true, at_clock: true, no_operator: true }
          );
          assert.deepEqual(await recordEnd(id), { open: false, at_now: true });
        } finally {
          close();
        }
      });

      it("refuses a credential that waits for a deletion of its tenant's cell, once the deletion commits", async () => {
        const target = await seedWorld(fx.owner);
        const { mint, deletion, close } = await sessions();
        try {
          await deletion.query("BEGIN");
          await deletion.query(
            `UPDATE ${cells()} SET desired_state = 'deleted' WHERE cell_id = $1`,
            [target.cellId]
          );
          const before = await credentialCount(target.tenantId);
          const minting = pending(mint.query(mintSql(), mintValues(target.tenantId)));
          await waitForWaiter(fx.owner, deletion);
          await deletion.query("COMMIT");
          await assert.rejects(minting, NO_LIVE_CELL);
          assert.equal(await credentialCount(target.tenantId), before);
        } finally {
          close();
        }
      });

      // A token family's record holds the family's expiry. A revocation or a delete before then
      // moves it to the database clock's time, so the prune keeps it 90 days from the end.
      const families = () => fx.q("exomem_oauth_token_families");
      const addFamily = async (grantId = world.grantId) =>
        (
          await fx.owner.query<{ id: string }>(
            `INSERT INTO ${families()} (grant_id, client_id, expires_at)
             VALUES ($1, $2, now() + interval '300 days') RETURNING id`,
            [grantId, world.clientId]
          )
        ).rows[0]!.id;
      const familyEnd = async (familyId: string) =>
        (
          await fx.owner.query<{ at_expiry: boolean; at_now: boolean }>(
            `SELECT expires_at > now() + interval '299 days' AS at_expiry,
                    coalesce(expires_at > now() - interval '1 minute' AND expires_at <= now(), false) AS at_now
             FROM ${log()} WHERE credential_kind = 'token_family' AND credential_id = $1`,
            [familyId]
          )
        ).rows[0];

      it("ends a token family's record at the database clock when the web app's role revokes it, whatever revoked_at says", async () => {
        const live = await addFamily();
        const revoked = await addFamily();
        assert.deepEqual(await familyEnd(live), { at_expiry: true, at_now: false });
        await fx.app.query(
          `UPDATE ${families()} SET revoked_at = now() - interval '200 days' WHERE id = $1`,
          [revoked]
        );
        assert.deepEqual(
          await familyEnd(revoked),
          { at_expiry: false, at_now: true },
          "a backdated revoked_at does not bring the prune forward"
        );
        assert.deepEqual(
          await familyEnd(live),
          { at_expiry: true, at_now: false },
          "a live family's record keeps its expiry"
        );
      });

      it("ends a record at the revoking statement, not at the start of a transaction that stayed open", async () => {
        const credential = await addServiceCredential();
        const family = await addFamily();
        const client = await fx.app.connect();
        let before: Date;
        try {
          await client.query("BEGIN");
          // The transaction clock stays at BEGIN while the statement clock moves on.
          before = (
            await client.query<{ before: Date }>(
              "SELECT pg_sleep(1.2), clock_timestamp() AS before"
            )
          ).rows[0]!.before;
          await client.query(
            `UPDATE ${serviceCredentials()} SET revoked_at = now(), revoked_by_principal_digest = $2 WHERE id = $1`,
            [credential, randomBytes(32)]
          );
          await client.query(`UPDATE ${families()} SET revoked_at = now() WHERE id = $1`, [family]);
          await client.query("COMMIT");
        } finally {
          client.release();
        }
        const { rows } = await fx.owner.query<{ credential_kind: string; expires_at: Date }>(
          `SELECT credential_kind, expires_at FROM ${log()}
           WHERE credential_id = ANY($1::uuid[]) AND credential_kind IN ('service_credential', 'token_family')`,
          [[credential, family]]
        );
        assert.equal(rows.length, 2);
        for (const row of rows) {
          assert.ok(
            row.expires_at >= before!,
            `the ${row.credential_kind} record ends at the revoking statement`
          );
        }
      });

      it("ends a record at its insert when the web app's role inserts a service credential or a token family already revoked", async () => {
        // The schema accepts such a row. Without an end, the credential's record would stay
        // open for ever and the family's would keep its future expiry, and the prune would
        // select neither.
        const credential = (
          await fx.app.query<{ id: string }>(
            `INSERT INTO ${serviceCredentials()}
               (tenant_id, principal, secret_digest, created_by_principal_digest, revoked_at, revoked_by_principal_digest)
             VALUES ($1, $2, $3, $4, now() - interval '200 days', $5) RETURNING id`,
            [
              world.tenantId,
              `service:t${randomBytes(6).toString("hex")}`,
              randomBytes(32),
              randomBytes(32),
              randomBytes(32),
            ]
          )
        ).rows[0]!.id;
        assert.deepEqual(await recordEnd(credential), { open: false, at_now: true });

        const family = (
          await fx.app.query<{ id: string }>(
            `INSERT INTO ${families()} (grant_id, client_id, expires_at, revoked_at)
             VALUES ($1, $2, now() + interval '300 days', now() - interval '200 days') RETURNING id`,
            [world.grantId, world.clientId]
          )
        ).rows[0]!.id;
        assert.deepEqual(await familyEnd(family), { at_expiry: false, at_now: true });
      });

      it("ends a token family's record when the web app's role deletes the family, and when a deleted grant cascades to it", async () => {
        const deleted = await addFamily();
        await fx.app.query(`DELETE FROM ${families()} WHERE id = $1`, [deleted]);
        assert.deepEqual(await familyEnd(deleted), { at_expiry: false, at_now: true });

        // Account deletion removes a grant, and the family goes with it.
        const grant = (
          await fx.owner.query<{ id: string }>(
            `INSERT INTO ${fx.q("exomem_oauth_grants")} (user_id, tenant_id, client_id, resource, scopes)
             VALUES ($1, $2, $3, $4, ARRAY['mcp:read']) RETURNING id`,
            [
              world.userId,
              world.tenantId,
              world.clientId,
              `https://gateway.example.test/mcp/${randomBytes(6).toString("hex")}`,
            ]
          )
        ).rows[0]!.id;
        const cascaded = await addFamily(grant);
        await fx.owner.query(`DELETE FROM ${fx.q("exomem_oauth_grants")} WHERE id = $1`, [grant]);
        assert.deepEqual(await familyEnd(cascaded), { at_expiry: false, at_now: true });
      });

      it("prunes a revoked token family's record 90 days after the revocation, and keeps a live family's", async () => {
        const live = await addFamily();
        const revoked = await addFamily();
        await fx.app.query(`UPDATE ${families()} SET revoked_at = now() WHERE id = $1`, [revoked]);
        const pruneAsApp = () =>
          fx.app.query(`SELECT ${fx.q("exomem_prune_issuance_log")}() AS deleted`);
        const kept = async () =>
          (
            await fx.owner.query<{ credential_id: string }>(
              `SELECT credential_id FROM ${log()} WHERE credential_id = ANY($1::uuid[])`,
              [[live, revoked]]
            )
          ).rows
            .map((row) => row.credential_id)
            .sort();
        await pruneAsApp();
        assert.deepEqual(await kept(), [live, revoked].sort(), "90 days have not passed");
        // The test cannot wait 90 days, so the owner moves the recorded end back.
        await fx.owner.query(
          `UPDATE ${log()} SET expires_at = now() - interval '91 days'
           WHERE credential_kind = 'token_family' AND credential_id = $1`,
          [revoked]
        );
        await pruneAsApp();
        assert.deepEqual(
          await kept(),
          [live],
          "the revoked family's record is gone; the live one stays"
        );
      });

      it("lets the maintenance run, as the web app's role, remove an expired download ticket row", async () => {
        const ticket = async (expires: string) =>
          (
            await fx.owner.query<{ id: string }>(
              `INSERT INTO ${fx.q("exomem_cloud_download_tickets")} (family_id, path_sha256, expires_at, created_at)
             VALUES ($1, $2, now() + ${expires}, now() - interval '2 hours') RETURNING id`,
              [world.familyId, randomBytes(32).toString("hex")]
            )
          ).rows[0]!.id;
        const live = await ticket("interval '10 minutes'");
        const expired = await ticket("interval '-1 hour'");
        __setExomemSqlForTests(tagged(fx.app));
        try {
          const result = await pruneIssuanceState();
          assert.equal(typeof result.records, "number");
          assert.ok((result.tickets ?? 0) >= 1);
        } finally {
          __setExomemSqlForTests(null);
        }
        const rows = await fx.owner.query<{ id: string }>(
          `SELECT id FROM ${fx.q("exomem_cloud_download_tickets")} WHERE id = ANY($1::uuid[])`,
          [[expired, live]]
        );
        assert.deepEqual(
          rows.rows.map((row) => row.id),
          [live]
        );
      });

      it("removes one expired ticket on issuance and keeps both issuance records", async () => {
        const tickets = fx.q("exomem_cloud_download_tickets");
        const expired = await fx.app.query<{ id: string }>(
          `INSERT INTO ${tickets} (family_id, path_sha256, expires_at)
           VALUES ($1, $2, now() - interval '1 minute') RETURNING id`,
          [world.familyId, randomBytes(32).toString("hex")]
        );
        const live = await fx.app.query<{ id: string }>(
          `INSERT INTO ${tickets} (family_id, path_sha256, expires_at)
           VALUES ($1, $2, now() + interval '10 minutes') RETURNING id`,
          [world.familyId, randomBytes(32).toString("hex")]
        );
        const ids = [expired.rows[0]!.id, live.rows[0]!.id];
        const retained = await fx.app.query<{ id: string }>(
          `SELECT id FROM ${tickets} WHERE id = ANY($1::uuid[])`,
          [ids]
        );
        assert.deepEqual(retained.rows.map((row) => row.id), [live.rows[0]!.id]);
        const recorded = await fx.owner.query<{ credential_id: string }>(
          `SELECT credential_id FROM ${log()} WHERE credential_id = ANY($1::uuid[])`,
          [ids]
        );
        assert.deepEqual(recorded.rows.map((row) => row.credential_id).sort(), ids.sort());
      });

      it("issues the ticket when all cleanup candidates are locked", async () => {
        const tickets = fx.q("exomem_cloud_download_tickets");
        const seeded = await fx.owner.query<{ id: string }>(
          `INSERT INTO ${tickets} (family_id, path_sha256, expires_at)
           SELECT $1, encode(public.gen_random_bytes(32), 'hex'), now() + n * interval '1 minute'
           FROM generate_series(1, 33) AS n RETURNING id`,
          [world.familyId]
        );
        const ids = seeded.rows.map((row) => row.id);
        await fx.owner.query(
          `UPDATE ${tickets} SET expires_at = expires_at - interval '1 hour' WHERE id = ANY($1::uuid[])`,
          [ids]
        );
        const locks = await fx.owner.connect();
        try {
          await locks.query("BEGIN");
          await locks.query(
            `SELECT id FROM ${tickets} WHERE id = ANY($1::uuid[])
             ORDER BY expires_at LIMIT 32 FOR UPDATE`,
            [ids]
          );
          const issued = await fx.app.query<{ id: string }>(
            `INSERT INTO ${tickets} (family_id, path_sha256, expires_at)
             VALUES ($1, $2, now() + interval '10 minutes') RETURNING id`,
            [world.familyId, randomBytes(32).toString("hex")]
          );
          assert.ok(issued.rows[0]?.id);
          const remaining = await fx.app.query(
            `SELECT id FROM ${tickets} WHERE id = ANY($1::uuid[])`,
            [ids]
          );
          assert.equal(remaining.rows.length, ids.length);
        } finally {
          await locks.query("ROLLBACK");
          locks.release();
        }
      });
    }
  );
}

describe("The migration that adds the log", { skip: !databaseUrl }, () => {
  let fx: LockFixture;
  let migrationRoot: string;
  const NO_GRANTS = "/nonexistent/exomem-cloud-grants.sql";

  type Seeded = {
    live: World;
    deleted: World;
    deletedSpentRevokedAt: string;
    stale: World;
    staleOld: { familyId: string; accessTokenId: string; refreshTokenId: string };
    staleRecent: { familyId: string; accessTokenId: string; refreshTokenId: string };
  };
  let seeded: Seeded;

  // A family with an access token and a refresh token, all of which expired the given number of days ago.
  const seedExpiredChain = async (world: World, daysAgo: number) => {
    const id = async (text: string, values: unknown[]): Promise<string> =>
      (await fx.owner.query<{ id: string }>(text, values)).rows[0]!.id;
    const familyId = await id(
      `INSERT INTO exomem_oauth_token_families (grant_id, client_id, created_at, expires_at)
       VALUES ($1, $2, now() - make_interval(days => $3 + 1), now() - make_interval(days => $3))
       RETURNING id`,
      [world.grantId, world.clientId, daysAgo]
    );
    const accessTokenId = await id(
      `INSERT INTO exomem_oauth_access_tokens
         (access_digest, grant_id, family_id, client_id, resource, scopes, created_at, expires_at)
       VALUES ($1, $2, $3, $4, 'https://example.test/mcp', ARRAY['mcp:read'],
               now() - make_interval(days => $5 + 1), now() - make_interval(days => $5))
       RETURNING id`,
      [randomBytes(32), world.grantId, familyId, world.clientId, daysAgo]
    );
    const refreshTokenId = await id(
      `INSERT INTO exomem_oauth_refresh_tokens (refresh_digest, family_id, created_at, expires_at)
       VALUES ($1, $2, now() - make_interval(days => $3 + 1), now() - make_interval(days => $3))
       RETURNING id`,
      [randomBytes(32), familyId, daysAgo]
    );
    return { familyId, accessTokenId, refreshTokenId };
  };

  before(async () => {
    fx = await createLockFixture("narrow", { migrate: false });
    migrationRoot = await mkdtemp(join(tmpdir(), "issuance-log-upgrade-"));
    for (const name of await readdir("migrations")) {
      if (name.endsWith(".sql") && name < "0132")
        await cp(join("migrations", name), join(migrationRoot, name));
    }
    // Earlier releases left default privileges that give the web app's role every right on a
    // table a migration creates; the new tables must not inherit them.
    await fx.admin.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE substrate_owner IN SCHEMA "${fx.schema}"
       GRANT ALL ON TABLES TO substrate_app`
    );
    await applyMigrations({
      databaseUrl: fx.roleUrl("substrate_owner"),
      migrationsDir: migrationRoot,
      grantsFile: NO_GRANTS,
    });
    // A tenant whose cell is live, with an older cell that was deleted and then re-admitted.
    const live = await seedWorld(fx.owner);
    await fx.owner.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'deleted')",
      [randomCellId(), live.tenantId]
    );
    // A tenant that a release before this one deleted: only a deleted cell, and a credential left live.
    const deleted = await seedWorld(fx.owner);
    await fx.owner.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
      [deleted.cellId]
    );
    const deletedSpentRevokedAt = (
      await fx.owner.query<{ at: string }>(
        "SELECT revoked_at::text AS at FROM exomem_cloud_service_credentials WHERE id = $1",
        [deleted.spent.serviceCredentialId]
      )
    ).rows[0]!.at;
    // A tenant with credentials that expired 100 days ago, which the prune would delete at once, and
    // credentials that expired 10 days ago, which it keeps.
    const stale = await seedWorld(fx.owner);
    const staleOld = await seedExpiredChain(stale, 100);
    const staleRecent = await seedExpiredChain(stale, 10);
    seeded = { live, deleted, deletedSpentRevokedAt, stale, staleOld, staleRecent };
    await applyMigrations({ databaseUrl: fx.roleUrl("substrate_owner"), grantsFile: NO_GRANTS });
  });

  after(async () => {
    await rm(migrationRoot, { recursive: true, force: true });
    await fx?.close();
  });

  it("writes one backfilled record for each credential row that existed, and gives the web app's role no right on the new tables", async () => {
    const world = seeded.live;

    const counts = await fx.owner.query<{
      credential_kind: string;
      count: number;
      backfilled: boolean;
    }>(
      `SELECT credential_kind, count(*)::int AS count, bool_and(backfilled) AS backfilled
       FROM exomem_cloud_issuance_log WHERE tenant_id = $1 GROUP BY credential_kind ORDER BY credential_kind`,
      [world.tenantId]
    );
    assert.deepEqual(counts.rows, [
      { credential_kind: "access_token", count: 2, backfilled: true },
      { credential_kind: "browser_session", count: 2, backfilled: true },
      { credential_kind: "refresh_token", count: 2, backfilled: true },
      { credential_kind: "service_credential", count: 2, backfilled: true },
      { credential_kind: "token_family", count: 2, backfilled: true },
    ]);
    const ends = await fx.owner.query(
      `SELECT count(*) FILTER (WHERE expires_at IS NULL)::int AS open,
              count(*) FILTER (WHERE expires_at IS NOT NULL)::int AS ended
       FROM exomem_cloud_issuance_log WHERE tenant_id = $1 AND credential_kind = 'service_credential'`,
      [world.tenantId]
    );
    assert.deepEqual(
      ends.rows,
      [{ open: 1, ended: 1 }],
      "the revoked service credential's backfilled record has an end, the live one's has none"
    );
    const familyEnds = await fx.owner.query(
      `SELECT family.revoked_at IS NOT NULL AS revoked,
              record.expires_at <= now() AS ended
       FROM exomem_cloud_issuance_log AS record
       JOIN exomem_oauth_token_families AS family ON family.id = record.credential_id
       WHERE record.tenant_id = $1 AND record.credential_kind = 'token_family'
       ORDER BY revoked`,
      [world.tenantId]
    );
    assert.deepEqual(
      familyEnds.rows,
      [
        { revoked: false, ended: false },
        { revoked: true, ended: true },
      ],
      "the revoked family's backfilled record has an end, the live family's keeps its expiry"
    );
    const role = await fx.owner.query(
      "SELECT DISTINCT database_role FROM exomem_cloud_issuance_log WHERE tenant_id = $1",
      [world.tenantId]
    );
    assert.deepEqual(
      role.rows,
      [{ database_role: "substrate_owner" }],
      "a backfilled record names the migrating role"
    );

    // has_table_privilege with a list answers true when the role holds any one of the rights.
    const held = await fx.owner.query<{ log: boolean; tickets: boolean; sequence: boolean }>(
      `SELECT has_table_privilege('substrate_app', 'exomem_cloud_issuance_log',
                'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS log,
              has_table_privilege('substrate_app', 'exomem_cloud_download_tickets',
                'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS tickets,
              has_sequence_privilege('substrate_app', pg_get_serial_sequence('exomem_cloud_issuance_log', 'id'),
                'USAGE, SELECT, UPDATE') AS sequence`
    );
    assert.deepEqual(
      held.rows[0],
      { log: false, tickets: false, sequence: false },
      "no right at all until the grants script runs"
    );
  });

  it("revokes, at the migration's time and with no revoking principal, the live service credentials of a tenant that has only deleted cells, and leaves a live tenant's alone", async () => {
    const state = async (credentialId: string) =>
      (
        await fx.owner.query<{
          revoked: boolean;
          no_operator: boolean;
          at_migration: boolean;
          record_end_matches: boolean;
        }>(
          `SELECT credential.revoked_at IS NOT NULL AS revoked,
                  credential.revoked_by_principal_digest IS NULL AS no_operator,
                  credential.revoked_at = record.recorded_at AS at_migration,
                  record.expires_at IS NOT DISTINCT FROM credential.revoked_at AS record_end_matches
           FROM exomem_cloud_service_credentials AS credential
           JOIN exomem_cloud_issuance_log AS record
             ON record.credential_kind = 'service_credential' AND record.credential_id = credential.id
           WHERE credential.id = $1`,
          [credentialId]
        )
      ).rows[0]!;
    const ended = await state(seeded.deleted.serviceCredentialId);
    assert.equal(ended.revoked, true, "the deleted tenant's credential ends");
    assert.equal(ended.no_operator, true, "no operator revoked it");
    assert.equal(
      ended.at_migration,
      true,
      "it ends at the migration's time, which stamps the record"
    );
    assert.equal(ended.record_end_matches, true, "its record ends at the same time");
    assert.equal(
      (await state(seeded.live.serviceCredentialId)).revoked,
      false,
      "a tenant with a live cell keeps its credential, whatever deleted cell it had before"
    );
    const spent = await fx.owner.query<{ at: string; operator: boolean }>(
      `SELECT revoked_at::text AS at, revoked_by_principal_digest IS NOT NULL AS operator
       FROM exomem_cloud_service_credentials WHERE id = $1`,
      [seeded.deleted.spent.serviceCredentialId]
    );
    assert.deepEqual(
      spent.rows,
      [{ at: seeded.deletedSpentRevokedAt, operator: true }],
      "a credential that was revoked before keeps its time and its operator"
    );
  });

  it("writes no record for a credential whose record the prune would delete at once, and one for each that is live or ended within 90 days", async () => {
    const recorded = async (kind: string, credentialId: string) =>
      (
        await fx.owner.query(
          "SELECT 1 FROM exomem_cloud_issuance_log WHERE credential_kind = $1 AND credential_id = $2",
          [kind, credentialId]
        )
      ).rowCount;
    for (const [label, rows, count] of [
      ["expired 100 days ago", seeded.staleOld, 0],
      ["expired 10 days ago", seeded.staleRecent, 1],
    ] as const) {
      assert.equal(await recorded("token_family", rows.familyId), count, `family ${label}`);
      assert.equal(
        await recorded("access_token", rows.accessTokenId),
        count,
        `access token ${label}`
      );
      assert.equal(
        await recorded("refresh_token", rows.refreshTokenId),
        count,
        `refresh token ${label}`
      );
    }
    assert.equal(
      await recorded("token_family", seeded.stale.familyId),
      1,
      "a live family has a record"
    );
    assert.equal(
      await recorded("service_credential", seeded.stale.spent.serviceCredentialId),
      1,
      "a service credential revoked before the migration ends at the migration's time, so its record is kept"
    );
  });
});
