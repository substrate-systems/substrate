import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Task 3.1: migration 0056 is the schema of record for C1-C1d. This suite
// exercises the generation/notify trigger, the one-active-cell-per-tenant
// partial unique index, and the check constraints — all against real
// PostgreSQL, per the shared contract in the Exomem design.

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
let pool: Pool | undefined;
let schema: string | undefined;

function cellId(fill: string): string {
  // 16 lowercase base32 (a-z2-7) characters, per C1's "identity and placement".
  return fill.repeat(16).slice(0, 16);
}

async function newTenant(): Promise<string> {
  const email = `cloud-cells-${randomUUID()}@example.test`;
  const user = await pool!.query<{ id: string }>("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    email,
  ]);
  const tenant = await pool!.query<{ id: string }>(
    "INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id",
    [user.rows[0]!.id]
  );
  return tenant.rows[0]!.id;
}

/** Migration 0129: one case as an operator run writes it when it starts. `over` replaces or adds columns. */
async function insertRemovalCase(
  client: Pool | PoolClient,
  over: Record<string, unknown> = {}
): Promise<string> {
  const row: Record<string, unknown> = {
    case_id: randomUUID(),
    tenant_id: randomUUID(),
    cell_id: cellId("m"),
    requester_id: randomUUID(),
    item_id: randomUUID(),
    reason_code: "owner_request",
    request_digest: randomBytes(32),
    state: "accepted",
    requested_at: "2026-03-01T08:00:00Z",
    approved_at: "2026-03-02T08:00:00Z",
    accepted_at: "2026-03-09T08:00:00Z",
    ...over,
  };
  const columns = Object.keys(row);
  await client.query(
    `INSERT INTO exomem_cloud_removal_cases (${columns.join(", ")})
     VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(row)
  );
  return String(row.case_id);
}

async function removalNumber(): Promise<number> {
  const { rows } = await pool!.query<{ running_number: string }>(
    "SELECT running_number FROM exomem_cloud_removal_case_counter"
  );
  assert.equal(rows.length, 1);
  return Number(rows[0]!.running_number);
}

describe("Exomem Cloud cells schema PostgreSQL integration", { skip: !databaseUrl }, () => {
  before(async () => {
    schema = `cloud_cells_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString() });
  });

  after(async () => {
    if (pool) await pool.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it("seeds exactly the one C1d rollout row", async () => {
    const rows = await pool!.query("SELECT id, paused FROM exomem_cloud_rollout");
    assert.deepEqual(rows.rows, [{ id: 1, paused: false }]);
  });

  it("rejects a second C1d row", async () => {
    await assert.rejects(
      pool!.query("INSERT INTO exomem_cloud_rollout (id) VALUES (2)"),
      /violates check constraint/
    );
  });

  it("rejects a malformed cell_id", async () => {
    const tenantId = await newTenant();
    await assert.rejects(
      pool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
        ["NOT-BASE32", tenantId]
      ),
      /violates check constraint/
    );
  });

  it("rejects an invalid desired_state, observed_state and hold_kind", async () => {
    const tenantId = await newTenant();
    await assert.rejects(
      pool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'booting')",
        [cellId("a"), tenantId]
      ),
      /violates check constraint/
    );
    await assert.rejects(
      pool!.query(
        `INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, observed_state)
         VALUES ($1, $2, 'running', 'booting')`,
        [cellId("b"), tenantId]
      ),
      /violates check constraint/
    );
    await assert.rejects(
      pool!.query(
        `INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, hold_kind)
         VALUES ($1, $2, 'running', 'reboot')`,
        [cellId("c"), tenantId]
      ),
      /violates check constraint/
    );
  });

  it("allows only one non-deleted cell row per tenant", async () => {
    const tenantId = await newTenant();
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cellId("d"), tenantId]
    );
    await assert.rejects(
      pool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'stopped')",
        [cellId("e"), tenantId]
      ),
      /duplicate key value violates unique constraint/
    );

    // Once the first row is deleted, the tenant may hold a fresh one.
    await pool!.query(
      "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
      [cellId("d")]
    );
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [cellId("e"), tenantId]
    );
    const active = await pool!.query(
      "SELECT cell_id FROM exomem_cloud_cells WHERE tenant_id = $1 AND desired_state <> 'deleted'",
      [tenantId]
    );
    assert.deepEqual(active.rows, [{ cell_id: cellId("e") }]);
  });

  it("bumps generation and notifies only when a desired column changes", async () => {
    const tenantId = await newTenant();
    const id = cellId("f");
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const listener = await pool!.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => {
      // LISTEN is database-wide, and the other test files that run beside this one write
      // their own cells, so only this cell's notifications count.
      if (message.channel === "exomem_cloud_cells" && message.payload === id) {
        notifications.push(message.payload);
      }
    });
    await listener.query("LISTEN exomem_cloud_cells");

    // An observed-only write (cellctl's shape) must not touch generation.
    await pool!.query(
      "UPDATE exomem_cloud_cells SET observed_state = 'running', ready = true WHERE cell_id = $1",
      [id]
    );
    // A desired-column write (Substrate's shape) must bump it and notify.
    await pool!.query("UPDATE exomem_cloud_cells SET desired_state = 'read_only' WHERE cell_id = $1", [
      id,
    ]);
    // Round-trip a query on the same connection so the async NOTIFY delivery,
    // which piggybacks on the protocol, has certainly been processed.
    await listener.query("SELECT 1");
    listener.release();

    const row = await pool!.query<{ generation: string; updated_at: Date }>(
      "SELECT generation, updated_at FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.equal(row.rows[0]!.generation, "2");
    assert.deepEqual(notifications, [id]);
  });

  // Migration 0129: cellctl must leave the cell alone as soon as an operator run owns it, and take it up
  // again as soon as the run lets go.
  it("bumps generation and notifies when the removal flag changes, and not when it is written again", async () => {
    const tenantId = await newTenant();
    const id = cellId("n");
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const listener = await pool!.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => {
      if (message.channel === "exomem_cloud_cells" && message.payload === id) {
        notifications.push(message.payload);
      }
    });
    await listener.query("LISTEN exomem_cloud_cells");

    const states: Array<{ removal_active: boolean; generation: string }> = [];
    for (const active of [false, true, true, false]) {
      const { rows } = await pool!.query(
        `UPDATE exomem_cloud_cells SET removal_active = $2 WHERE cell_id = $1
         RETURNING removal_active, generation`,
        [id, active]
      );
      states.push(rows[0]);
    }
    await listener.query("SELECT 1");
    listener.release();

    assert.deepEqual(states, [
      { removal_active: false, generation: "1" },
      { removal_active: true, generation: "2" },
      { removal_active: true, generation: "2" },
      { removal_active: false, generation: "3" },
    ]);
    assert.deepEqual(notifications, [id, id]);
  });

  it("raises the running number of the removal cases with each change, also for two writers at once", async () => {
    const start = await removalNumber();
    const first = await pool!.connect();
    const second = await pool!.connect();
    try {
      await first.query("BEGIN");
      await second.query("BEGIN");
      const caseId = await insertRemovalCase(first);
      const { rows: pids } = await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const waiting = insertRemovalCase(second);
      // The second writer is really inside its statement and waits for the first one.
      for (let attempt = 0; ; attempt += 1) {
        const { rows } = await pool!.query<{ blocked: boolean }>(
          "SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked",
          [pids[0]!.pid]
        );
        if (rows[0]!.blocked) break;
        assert.ok(attempt < 200, "the second writer never waited for the first");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(await removalNumber(), start);
      await first.query("COMMIT");
      await waiting;
      assert.equal(await removalNumber(), start + 1);
      await second.query("COMMIT");
      assert.equal(await removalNumber(), start + 2);

      await pool!.query(
        `UPDATE exomem_cloud_removal_cases SET state = 'rolled_back', rolled_back_at = now()
         WHERE case_id = $1`,
        [caseId]
      );
      assert.equal(await removalNumber(), start + 3);

      // A change that does not commit leaves no gap between the cases and their number.
      await first.query("BEGIN");
      await insertRemovalCase(first);
      await first.query("ROLLBACK");
      assert.equal(await removalNumber(), start + 3);
    } finally {
      // An open transaction must not reach another test through the pool.
      first.release(true);
      second.release(true);
    }
  });

  it("keeps a removal case after its cell and its account are gone, and refuses to delete one", async () => {
    const tenantId = await newTenant();
    const id = cellId("o");
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const caseId = await insertRemovalCase(pool!, { tenant_id: tenantId, cell_id: id });
    await pool!.query("DELETE FROM exomem_cloud_cells WHERE cell_id = $1", [id]);
    await pool!.query("DELETE FROM exomem_tenants WHERE id = $1", [tenantId]);

    const number = await removalNumber();
    for (const statement of [
      "DELETE FROM exomem_cloud_removal_cases",
      "TRUNCATE exomem_cloud_removal_cases",
      "DELETE FROM exomem_cloud_removal_case_counter",
      "TRUNCATE exomem_cloud_removal_case_counter",
      "UPDATE exomem_cloud_removal_case_counter SET running_number = running_number - 1",
    ]) {
      await assert.rejects(pool!.query(statement), /a removal case stays/, statement);
    }
    const { rows } = await pool!.query(
      "SELECT cell_id, state FROM exomem_cloud_removal_cases WHERE case_id = $1 AND tenant_id = $2",
      [caseId, tenantId]
    );
    assert.deepEqual(rows, [{ cell_id: id, state: "accepted" }]);
    assert.equal(await removalNumber(), number);

    // Exported cases are loaded into a database from an older backup, and then the number follows.
    await pool!.query(
      "UPDATE exomem_cloud_removal_case_counter SET running_number = greatest(running_number, $1)",
      [number + 5]
    );
    assert.equal(await removalNumber(), number + 5);
  });

  it("refuses a removal case with an unknown state, free text or a missing time", async () => {
    const clean = {
      clean_snapshot_id: "a".repeat(64),
      clean_snapshot_at: "2026-03-09T10:00:00Z",
    };
    const closed = {
      ...clean,
      state: "closed",
      request_digest: null,
      live_removed_at: "2026-03-09T12:00:00Z",
      expires_on: "2026-04-14",
      closed_at: "2026-04-15T08:00:00Z",
    };
    const refused: Array<[string, Record<string, unknown>]> = [
      ["an unknown state", { ...clean, state: "deleted" }],
      ["a reason in words", { reason_code: "An invented reason" }],
      ["a cell id that is no cell id", { cell_id: "An invented title" }],
      ["a snapshot id that is no snapshot id", { ...clean, clean_snapshot_id: "invented/path.md" }],
      ["a digest of another length", { request_digest: randomBytes(20) }],
      ["an open case without the digest of its request", { request_digest: null }],
      ["a retiring case without its clean snapshot", { state: "retiring" }],
      ["a snapshot id without its time", { ...clean, clean_snapshot_at: null }],
      ["a live removal without its time", { ...clean, state: "live_removed" }],
      ["a closed case without its expiry date", { ...closed, expires_on: null }],
      ["a closed case that keeps the digest", { ...closed, request_digest: randomBytes(32) }],
      ["a rolled back case without its time", { state: "rolled_back" }],
      [
        "a way back after the item has left the cell",
        {
          state: "rolled_back",
          rolled_back_at: "2026-03-10T08:00:00Z",
          live_removed_at: "2026-03-09T09:00:00Z",
        },
      ],
      ["an undone case without its time", { ...clean, state: "undone" }],
      ["a start before the approval", { accepted_at: "2026-03-01T09:00:00Z" }],
      ["a volume without its day", { local_volumes_deleted_on: [null] }],
    ];
    const number = await removalNumber();
    for (const [what, over] of refused) {
      await assert.rejects(insertRemovalCase(pool!, over), { code: "23514" }, what);
    }
    assert.equal(await removalNumber(), number);

    const caseId = await insertRemovalCase(pool!, closed);
    await pool!.query(
      `UPDATE exomem_cloud_removal_cases SET state = 'undone', undone_at = now() WHERE case_id = $1`,
      [caseId]
    );
  });

  it("always touches updated_at, even on an observed-only write", async () => {
    const tenantId = await newTenant();
    const id = cellId("g");
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );
    const before1 = await pool!.query<{ updated_at: Date }>(
      "SELECT updated_at FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pool!.query("UPDATE exomem_cloud_cells SET ready = true WHERE cell_id = $1", [id]);
    const after1 = await pool!.query<{ updated_at: Date; generation: string }>(
      "SELECT updated_at, generation FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.ok(after1.rows[0]!.updated_at.getTime() > before1.rows[0]!.updated_at.getTime());
    assert.equal(after1.rows[0]!.generation, "1");
  });

  // Security review finding 16: the trigger now also fires BEFORE INSERT,
  // unconditionally -- a brand new cell row is itself a desired state the
  // controller has never observed, so cellctl must be woken for it exactly
  // like any other desired-column change, without waiting for a
  // following UPDATE. No generation bump on INSERT: the column's own
  // DEFAULT 1 is already correct.
  it("notifies on INSERT too, leaving generation at its default of 1", async () => {
    const tenantId = await newTenant();
    const id = cellId("i");
    const listener = await pool!.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => {
      // LISTEN is database-wide; a parallel test's cell must not count as this insert.
      if (message.channel === "exomem_cloud_cells" && message.payload === id) {
        notifications.push(message.payload);
      }
    });
    await listener.query("LISTEN exomem_cloud_cells");

    // Another schema's trigger can notify on this same channel during the insert.
    await listener.query("SELECT pg_notify('exomem_cloud_cells', $1)", [cellId("z")]);

    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'stopped')",
      [id, tenantId]
    );
    await listener.query("SELECT 1");
    listener.release();

    assert.deepEqual(notifications, [id]);
    const row = await pool!.query<{ generation: string }>(
      "SELECT generation FROM exomem_cloud_cells WHERE cell_id = $1",
      [id]
    );
    assert.equal(row.rows[0]!.generation, "1");
  });

  // Security review finding 16: RESTRICT, not CASCADE -- a tenant row must
  // never disappear out from under any still-existing Cloud cell row,
  // including one already marked desired_state = 'deleted' (the app never
  // hard-deletes a cell row; the lifecycle sweep only ever soft-deletes it).
  // Only once the row itself is actually gone can the tenant be removed.
  it("refuses to delete a tenant while any Cloud cell row still references it (RESTRICT, not CASCADE)", async () => {
    const tenantId = await newTenant();
    const id = cellId("j");
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [id, tenantId]
    );

    await assert.rejects(
      pool!.query("DELETE FROM exomem_tenants WHERE id = $1", [tenantId]),
      /violates foreign key constraint/
    );

    // A soft-deleted cell row is still a row -- RESTRICT keeps blocking it,
    // unlike the old CASCADE which would have silently taken the cell row
    // (and any of its history) out along with the tenant.
    await pool!.query("UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1", [id]);
    await assert.rejects(
      pool!.query("DELETE FROM exomem_tenants WHERE id = $1", [tenantId]),
      /violates foreign key constraint/
    );

    // The deletion also left an issued entry, which holds the cell row by RESTRICT too.
    await pool!.query("DELETE FROM exomem_cloud_issued_entries WHERE cell_id = $1", [id]);
    await pool!.query("DELETE FROM exomem_cloud_cells WHERE cell_id = $1", [id]);
    await pool!.query("DELETE FROM exomem_tenants WHERE id = $1", [tenantId]);
    const remaining = await pool!.query("SELECT id FROM exomem_tenants WHERE id = $1", [tenantId]);
    assert.equal(remaining.rows.length, 0);
  });

  it("holds C1c and C1b as plain writable tables", async () => {
    await pool!.query(
      "INSERT INTO exomem_cloud_capacity (node, cell_slots, attachments_used) VALUES ($1, 4, 1)",
      [`node-${randomUUID()}`]
    );
    await pool!.query(
      "INSERT INTO exomem_cloud_settings (key, value) VALUES ('cell_image', '\"sha256:abc\"'::jsonb)"
    );
    const settings = await pool!.query("SELECT value FROM exomem_cloud_settings WHERE key = 'cell_image'");
    assert.equal(settings.rows[0]!.value, "sha256:abc");
  });
});

describe("migration 0129 on a database with running cells", { skip: !databaseUrl }, () => {
  it("changes nothing of a running cell and wakes nobody", async () => {
    const migrations = resolve(process.cwd(), "migrations");
    const added = "0129_exomem_cloud_removal_cases.sql";
    const dir = mkdtempSync(join(tmpdir(), "removal-migration-"));
    const upgraded = `cloud_cells_upgrade_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    try {
      // A database as it was before this migration.
      for (const file of readdirSync(migrations)) {
        if (file < added) cpSync(join(migrations, file), join(dir, file));
      }
      await ensureExomemPostgresTestExtensions(databaseUrl!);
      await admin.query(`CREATE SCHEMA "${upgraded}"`);
      const scoped = new URL(databaseUrl!);
      scoped.searchParams.set("options", `-c search_path=${upgraded},public`);
      await applyMigrations({ databaseUrl: scoped.toString(), migrationsDir: dir });
      const cells = new Pool({ connectionString: scoped.toString() });
      try {
        const ids = [cellId("p"), cellId("q")];
        for (const id of ids) {
          const user = await cells.query<{ id: string }>(
            "INSERT INTO exomem_users (email) VALUES ($1) RETURNING id",
            [`cloud-cells-${randomUUID()}@example.test`]
          );
          const tenant = await cells.query<{ id: string }>(
            "INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id",
            [user.rows[0]!.id]
          );
          await cells.query(
            `INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state)
             VALUES ($1, $2, 'running')`,
            [id, tenant.rows[0]!.id]
          );
        }
        const read = () => cells.query("SELECT * FROM exomem_cloud_cells ORDER BY cell_id");
        const earlier = (await read()).rows;
        const listener = await cells.connect();
        const woken: string[] = [];
        // Other suites use the same channel, so only these two cells count.
        listener.on("notification", (message) => {
          if (ids.includes(message.payload ?? "")) woken.push(message.payload!);
        });
        try {
          await listener.query("LISTEN exomem_cloud_cells");
          cpSync(join(migrations, added), join(dir, added));
          await applyMigrations({ databaseUrl: scoped.toString(), migrationsDir: dir });
          await listener.query("SELECT 1");
        } finally {
          listener.release();
        }

        assert.equal(earlier.length, 2);
        assert.deepEqual(
          (await read()).rows,
          earlier.map((row) => ({ ...row, removal_active: false }))
        );
        assert.deepEqual(woken, []);
      } finally {
        await cells.end();
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${upgraded}" CASCADE`);
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
