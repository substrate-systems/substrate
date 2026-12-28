import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { randomCloudCellId } from "../cloud-admission";
import { handleHomeSoundiizRequest } from "../cloud-home-soundiiz";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { gatewaySoundiizIsOn, turnSoundiizOn } from "../destination-switches";
import { digestSecret, generateExternalToken } from "../security";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Home's Soundiiz switch and the gateway's read of it against real PostgreSQL.

process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const UNNAMED = { EXOMEM_CLOUD_HOME_CHANNEL_ENABLED: "true" };
const ENV = { ...UNNAMED, EXOMEM_CLOUD_SOUNDIIZ_ALL_CELLS: "true" };

let pool: Pool;
let schema: string;

type Owner = { userId: string; tenantId: string; cellId: string; cookie: string; csrf: string };

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const text = strings.reduce(
      (result, part, index) => result + (index ? `$${index}` : "") + part,
      ""
    );
    const result = await client.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}

async function owner(): Promise<Owner> {
  const user = await pool.query("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `playlists-${randomUUID()}@example.test`,
  ]);
  const userId = user.rows[0].id;
  const tenant = await pool.query(
    "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running') RETURNING id",
    [userId]
  );
  const tenantId = tenant.rows[0].id;
  const cellId = randomCloudCellId();
  await pool.query(
    "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
    [cellId, tenantId]
  );
  await pool.query(
    "UPDATE exomem_cloud_cells SET ready = true, observed_state = 'running', observed_image = $2 WHERE cell_id = $1",
    [cellId, "registry.example.test/exomem@sha256:" + "a".repeat(64)]
  );
  const cookie = generateExternalToken();
  const csrf = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
    [userId, tenantId, digestSecret(cookie), digestSecret(csrf)]
  );
  return { userId, tenantId, cellId, cookie, csrf };
}

async function home(
  who: Owner,
  body?: unknown,
  env: Record<string, string | undefined> = ENV,
  headers: Record<string, string> = {}
) {
  const response = await handleHomeSoundiizRequest(
    new Request("https://app.example.test/api/exomem/cloud/home/soundiiz", {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie: `exomem_session=${who.cookie}; exomem_csrf=${who.csrf}`,
        origin: "https://app.example.test",
        host: "app.example.test",
        "x-exomem-csrf": who.csrf,
        "content-type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { env }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const isOn = async (who: Owner) =>
  (
    await pool.query("SELECT 1 FROM exomem_destination_switches WHERE tenant_id = $1", [
      who.tenantId,
    ])
  ).rowCount === 1;

describe("Soundiiz switch PostgreSQL boundary", { skip: !databaseUrl }, () => {
  before(async () => {
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    schema = `destination_switches_it_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.end();
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    pool = new Pool({ connectionString: scoped.toString() });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(async (work) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(taggedSql(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool?.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it("is off until the owner turns it on, and off again at once, for that person alone", async () => {
    const [who, other] = [await owner(), await owner()];
    assert.deepEqual(await home(who), { status: 200, body: { state: "off" } });
    assert.equal(await gatewaySoundiizIsOn(who.tenantId), false);

    assert.deepEqual(await home(who, { on: true }), { status: 200, body: { state: "on" } });
    assert.deepEqual((await home(who)).body, { state: "on" });
    assert.equal(await gatewaySoundiizIsOn(who.tenantId), true);
    assert.deepEqual((await home(other)).body, { state: "off" });
    assert.equal(await gatewaySoundiizIsOn(other.tenantId), false);

    assert.deepEqual((await home(other, { on: false })).body, { state: "off" });
    assert.equal(await gatewaySoundiizIsOn(who.tenantId), true);

    assert.deepEqual(await home(who, { on: false }), { status: 200, body: { state: "off" } });
    assert.equal(await gatewaySoundiizIsOn(who.tenantId), false);
    assert.equal(await isOn(who), false, "off leaves no row");
  });

  it("keeps the time when what is on is turned on again", async () => {
    const who = await owner();
    await home(who, { on: true });
    await pool.query(
      "UPDATE exomem_destination_switches SET turned_on_at = '2026-01-02T03:04:05Z' WHERE tenant_id = $1",
      [who.tenantId]
    );
    assert.deepEqual((await home(who, { on: true })).body, { state: "on" });
    const { rows } = await pool.query(
      "SELECT turned_on_at FROM exomem_destination_switches WHERE tenant_id = $1",
      [who.tenantId]
    );
    assert.deepEqual(
      rows.map((row) => row.turned_on_at.toISOString()),
      ["2026-01-02T03:04:05.000Z"]
    );
  });

  it("changes nothing without the page's proof, or for an access token", async () => {
    const who = await owner();
    const forged = await home(who, { on: true }, ENV, { "x-exomem-csrf": "forged" });
    assert.equal(forged.status, 403);
    const elsewhere = await home(who, { on: true }, ENV, { origin: "https://other.example.test" });
    assert.equal(elsewhere.status, 403);
    // An AI app's access token is no session, so it opens nothing here.
    const token = await home(who, { on: true }, ENV, {
      cookie: "",
      authorization: `Bearer ${generateExternalToken()}`,
    });
    assert.equal(token.status, 401);
    assert.equal(await isOn(who), false);

    await home(who, { on: true });
    const off = await home(who, { on: false }, ENV, { "x-exomem-csrf": "forged" });
    assert.equal(off.status, 403);
    assert.equal(await isOn(who), true);
  });

  it("refuses a body that is not exactly one choice", async () => {
    const who = await owner();
    for (const body of [{}, { on: "true" }, { on: true, tenant: randomUUID() }, []]) {
      assert.equal((await home(who, body)).status, 400, JSON.stringify(body));
    }
    assert.equal(await isOn(who), false);
  });

  it("offers nothing to a reviewer account, and refuses its changes", async () => {
    const who = await owner();
    const credential = await pool.query(
      `INSERT INTO exomem_marketplace_reviewer_credentials
         (provider, username_digest, password_hash, owner_user_id, tenant_id, fixture_version,
          fixture_payload_digest, created_by_principal_digest, expires_at)
       VALUES ('openai', $1, '$argon2id$fixture', $2, $3, 'v1', $4, $5, now() + interval '1 day')
       RETURNING id`,
      [
        digestSecret(randomUUID()),
        who.userId,
        who.tenantId,
        "c".repeat(64),
        digestSecret("principal"),
      ]
    );
    await pool.query(
      "UPDATE exomem_sessions SET reviewer_credential_id = $1 WHERE tenant_id = $2",
      [credential.rows[0].id, who.tenantId]
    );
    assert.equal((await home(who)).status, 404);
    for (const on of [true, false]) assert.equal((await home(who, { on })).status, 403);
    assert.equal(await isOn(who), false);
  });

  it("refuses an account that is being deleted, or that another person owns", async () => {
    const [who, stranger] = [await owner(), await owner()];
    assert.equal(await turnSoundiizOn({ tenantId: who.tenantId, userId: stranger.userId }), false);
    await pool.query("UPDATE exomem_tenants SET status = 'deletion_pending' WHERE id = $1", [
      who.tenantId,
    ]);
    assert.equal(await turnSoundiizOn(who), false);
    assert.equal(await isOn(who), false);
  });

  it("is offered only on the cells that the setting names, and can still be turned off elsewhere", async (t) => {
    const [inside, outside] = [await owner(), await owner()];
    const named = {
      ...UNNAMED,
      EXOMEM_CLOUD_SOUNDIIZ_CELL_IDS: JSON.stringify([inside.cellId]),
    };
    assert.equal((await home(inside, undefined, UNNAMED)).status, 404, "unset is off");
    assert.equal((await home(inside, undefined, named)).status, 200);
    assert.equal((await home(outside, undefined, named)).status, 404);
    assert.equal((await home(outside, { on: true }, named)).status, 404);
    assert.equal(await isOn(outside), false);

    const warn = t.mock.method(console, "warn", () => undefined);
    const broken = { ...UNNAMED, EXOMEM_CLOUD_SOUNDIIZ_CELL_IDS: "not a list" };
    assert.equal((await home(inside, undefined, broken)).status, 404);
    const logged = JSON.stringify(warn.mock.calls.map((call) => call.arguments));
    assert.match(logged, /EXOMEM_CLOUD_SOUNDIIZ_CELL_IDS/);
    assert.doesNotMatch(logged, /not a list/);

    await home(inside, { on: true }, named);
    assert.deepEqual(await home(inside, undefined, UNNAMED), {
      status: 200,
      body: { state: "on" },
    });
    assert.deepEqual((await home(inside, { on: false }, UNNAMED)).body, { state: "off" });
    assert.equal(await isOn(inside), false);
  });

  it("never reads a failure as off", async () => {
    const who = await owner();
    await home(who, { on: true });
    const working = taggedSql(pool);
    const silent = mock.method(console, "error", () => undefined);
    __setExomemSqlForTests(async (strings, ...values) => {
      if (strings.join("").includes("soundiiz-switch")) throw new Error("database down");
      return working(strings, ...values);
    });
    try {
      assert.equal((await home(who)).status, 500);
    } finally {
      __setExomemSqlForTests(working);
      silent.mock.restore();
    }
    // The gateway reads over a connection of its own with a time limit, so the table itself is held.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE exomem_destination_switches IN ACCESS EXCLUSIVE MODE");
      await assert.rejects(gatewaySoundiizIsOn(who.tenantId));
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    assert.equal(await gatewaySoundiizIsOn(who.tenantId), true);
  });
});
