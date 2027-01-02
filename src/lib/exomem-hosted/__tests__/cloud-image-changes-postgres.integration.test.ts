import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import {
  createLockFixture,
  seedWorld,
  tableSnapshot,
  type LockFixture,
  type LockState,
  type World,
} from "./identity-lock-fixture";

// The record of image changes (design D13) as the real roles. Narrow is what the grants script
// gives. Wide adds every right on every table, so there only the guard protects the record.

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const STATES: LockState[] = ["narrow", "wide"];

const image = (digit: string) => `registry.example.test/exomem-cell@sha256:${digit.repeat(64)}`;

type Line = {
  subject: string;
  cell_id: string | null;
  old_image: string | null;
  new_image: string | null;
  database_role: string;
};

for (const state of STATES) {
  describe(
    `The record of image changes against the service roles, ${state} rights`,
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

      const record = () => fx.q("exomem_cloud_image_changes");

      /** The lines that `change` adds, in order. */
      async function linesOf(change: () => Promise<unknown>): Promise<Line[]> {
        const { rows } = await fx.owner.query(
          `SELECT coalesce(max(id), 0) AS last FROM ${record()}`
        );
        await change();
        return (
          await fx.owner.query<Line>(
            `SELECT subject, cell_id, old_image, new_image, database_role FROM ${record()}
             WHERE id > $1 ORDER BY id`,
            [rows[0].last]
          )
        ).rows;
      }

      const setRelease = (pool: Pool | PoolClient, value: string) =>
        pool.query(
          `INSERT INTO ${fx.q("exomem_cloud_settings")} (key, value) VALUES ('cell_image', $1::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [JSON.stringify(value)]
        );
      const setDesired = (pool: Pool | PoolClient, value: string | null) =>
        pool.query(
          `UPDATE ${fx.q("exomem_cloud_cells")} SET desired_image = $2 WHERE cell_id = $1`,
          [world.cellId, value]
        );

      it("writes one line for each image that the web app's role sets, changes or clears, with the old and the new image", async () => {
        const cell = {
          subject: "cell_desired",
          cell_id: world.cellId,
          database_role: "substrate_app",
        };
        const release = { subject: "release", cell_id: null, database_role: "substrate_app" };
        const lines = await linesOf(async () => {
          await setDesired(fx.app, image("a"));
          await setDesired(fx.app, image("b"));
          await setDesired(fx.app, image("b"));
          await setDesired(fx.app, null);
          await setRelease(fx.app, image("a"));
          await setRelease(fx.app, image("a"));
          await setRelease(fx.app, image("b"));
          await fx.app.query(
            `INSERT INTO ${fx.q("exomem_cloud_settings")} (key, value) VALUES ('another_key', '"x"')`
          );
        });
        assert.deepEqual(lines, [
          { ...cell, old_image: null, new_image: image("a") },
          { ...cell, old_image: image("a"), new_image: image("b") },
          { ...cell, old_image: image("b"), new_image: null },
          { ...release, old_image: null, new_image: image("a") },
          { ...release, old_image: image("a"), new_image: image("b") },
        ]);
      });

      it("writes a line when the release image moves through a renamed key", async () => {
        const settings = fx.q("exomem_cloud_settings");
        await setRelease(fx.app, image("b"));
        const lines = await linesOf(async () => {
          await fx.app.query(`UPDATE ${settings} SET key = 'parked' WHERE key = 'cell_image'`);
          await fx.app.query(
            `INSERT INTO ${settings} (key, value) VALUES ('prepared', $1::jsonb)`,
            [JSON.stringify(image("c"))]
          );
          await fx.app.query(`UPDATE ${settings} SET key = 'cell_image' WHERE key = 'prepared'`);
        });
        assert.deepEqual(
          lines.map((line) => [line.subject, line.old_image, line.new_image]),
          [
            ["release", image("b"), null],
            ["release", null, image("c")],
          ]
        );
      });

      it("writes a line for the image that the controller reports and for its last good image, and none for a plain status update", async () => {
        const cells = fx.q("exomem_cloud_cells");
        const lines = await linesOf(async () => {
          await fx.cellctl.query(
            `UPDATE ${cells} SET observed_image = $2, ready = true, observed_at = now() WHERE cell_id = $1`,
            [world.cellId, image("a")]
          );
          await fx.cellctl.query(
            `UPDATE ${cells} SET observed_image = $2, ready = false, observed_at = now() WHERE cell_id = $1`,
            [world.cellId, image("a")]
          );
          await fx.cellctl.query(
            `UPDATE ${fx.q("exomem_cloud_rollout")} SET last_good_image = $1, updated_at = now() WHERE id = 1`,
            [image("a")]
          );
          await fx.cellctl.query(
            `UPDATE ${fx.q("exomem_cloud_rollout")} SET paused = false, updated_at = now() WHERE id = 1`
          );
        });
        const controller = {
          old_image: null,
          new_image: image("a"),
          database_role: "exomem_cellctl",
        };
        assert.deepEqual(lines, [
          { subject: "cell_observed", cell_id: world.cellId, ...controller },
          { subject: "last_good", cell_id: null, ...controller },
        ]);
      });

      it("writes the line to the real record when a temporary table carries its name, and none for a transaction that rolls back", async () => {
        const client = await fx.app.connect();
        try {
          await client.query(
            `CREATE TEMP TABLE exomem_cloud_image_changes (
               id bigint, changed_at timestamptz, subject text, cell_id text, old_image text,
               new_image text, database_role text)`
          );
          const shadowed = await linesOf(() => setDesired(client, image("d")));
          assert.equal(shadowed.length, 1);
          assert.equal(shadowed[0]!.new_image, image("d"));
          const rolledBack = await linesOf(async () => {
            await client.query("BEGIN");
            await setDesired(client, image("e"));
            await client.query("ROLLBACK");
          });
          assert.deepEqual(rolledBack, []);
        } finally {
          client.release(true);
        }
      });

      it("refuses every write on the record from the web app, the controller and the gateway", async () => {
        const before = await tableSnapshot(fx.owner, record());
        const attacks = [
          `INSERT INTO ${record()} (subject, new_image, database_role) VALUES ('release', 'x', 'substrate_app')`,
          `UPDATE ${record()} SET new_image = 'x'`,
          `DELETE FROM ${record()}`,
          `TRUNCATE ${record()}`,
          `DROP TRIGGER exomem_cloud_cells_desired_image_update_record ON ${fx.q("exomem_cloud_cells")}`,
          `ALTER TABLE ${fx.q("exomem_cloud_settings")} DISABLE TRIGGER ALL`,
          `DROP TABLE ${record()}`,
          "SET session_replication_role = replica",
        ];
        for (const [role, pool] of Object.entries({
          app: fx.app,
          cellctl: fx.cellctl,
          gateway: fx.gateway,
        })) {
          for (const attack of attacks) {
            await assert.rejects(pool.query(attack), { code: "42501" }, `${role}: ${attack}`);
          }
        }
        assert.equal(await tableSnapshot(fx.owner, record()), before);
      });

      it("refuses every role a trigger on its own table that runs the recording function", async () => {
        for (const pool of [fx.app, fx.cellctl, fx.gateway, fx.audit]) {
          const client = await pool.connect();
          try {
            await client.query("CREATE TEMP TABLE forged (key text, value jsonb)");
            await assert.rejects(
              client.query(
                `CREATE TRIGGER forged AFTER INSERT ON forged FOR EACH ROW
                 EXECUTE FUNCTION ${fx.q("exomem_record_image_change")}('release')`
              ),
              { code: "42501" }
            );
          } finally {
            client.release(true);
          }
        }
      });

      it("fails the image change with an error that names the record when no line can be written, and lets a plain status update pass", async () => {
        await setDesired(fx.owner, image("a"));
        await fx.owner.query(`ALTER TABLE ${record()} RENAME TO image_changes_away`);
        try {
          for (const change of [
            () => setDesired(fx.app, image("f")),
            () => setRelease(fx.app, image("f")),
          ]) {
            await assert.rejects(change(), (error: Error) => {
              assert.match(error.message, /exomem_cloud_image_changes/);
              return true;
            });
          }
          const status = await fx.cellctl.query(
            `UPDATE ${fx.q("exomem_cloud_cells")} SET ready = true, observed_at = now() WHERE cell_id = $1`,
            [world.cellId]
          );
          assert.equal(status.rowCount, 1);
        } finally {
          await fx.owner.query(
            `ALTER TABLE "${fx.schema}".image_changes_away RENAME TO exomem_cloud_image_changes`
          );
        }
        const { rows } = await fx.owner.query(
          `SELECT desired_image FROM ${fx.q("exomem_cloud_cells")} WHERE cell_id = $1`,
          [world.cellId]
        );
        assert.equal(rows[0].desired_image, image("a"), "the refused change left the image alone");
      });
    }
  );
}
