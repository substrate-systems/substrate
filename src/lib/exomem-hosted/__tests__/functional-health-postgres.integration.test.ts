import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
let accepted: { success: boolean; messageId?: string } = {
  success: true,
  messageId: "synthetic-id",
};
let sends = 0;
let recipient: string | undefined;
mock.module("@/lib/brevo", {
  namedExports: {
    sendTransactionalEmail: async (input: { to: string }) => {
      sends += 1;
      recipient = input.to;
      return accepted;
    },
  },
});

// Real PostgreSQL and real handlers catch storage, ordering and authorization failures together.
describe("functional health PostgreSQL boundary", { skip: !databaseUrl }, () => {
  let admin: Pool;
  let scoped: Pool;
  let schema: string;
  let health: typeof import("../functional-health");
  let store: typeof import("../functional-health-store");
  let control: typeof import("../../../app/healthz/route");
  let email: typeof import("../../../app/healthz/email/route");
  let alarms: typeof import("../../../app/healthz/alarms/route");
  let controlJob: typeof import("../../../app/api/cron/exomem-health-control/route");
  let emailJob: typeof import("../../../app/api/cron/exomem-health-email/route");

  before(async () => {
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    admin = new Pool({ connectionString: databaseUrl });
    schema = `health_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${schema},public`);
    process.env.DATABASE_URL = url.toString();
    process.env.EXOMEM_HOSTED_SCHEDULER_SECRET = "synthetic-scheduler";
    process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256 = "a".repeat(64);
    // The email proof starts a canary through the real start request, which needs these.
    process.env.EXOMEM_HEALTH_START_CANARY_EMAIL = "canary@example.invalid";
    process.env.EXOMEM_CONTROL_PLANE_KEY = randomBytes(32).toString("base64url");
    process.env.EXOMEM_PUBLIC_BASE_URL = "https://exomem.example.invalid";
    scoped = new Pool({ connectionString: url.toString() });
    // The email proof also reads the outboxes, so the schema is the whole one.
    await applyMigrations({ databaseUrl: url.toString() });
    health = await import("../functional-health");
    store = await import("../functional-health-store");
    control = await import("../../../app/healthz/route");
    email = await import("../../../app/healthz/email/route");
    alarms = await import("../../../app/healthz/alarms/route");
    controlJob = await import("../../../app/api/cron/exomem-health-control/route");
    emailJob = await import("../../../app/api/cron/exomem-health-email/route");
  });
  beforeEach(async () => {
    await scoped.query("TRUNCATE exomem_health_proofs, exomem_hosted_alert_transitions");
    sends = 0;
    accepted = { success: true, messageId: "synthetic-id" };
  });
  after(async () => {
    await store?.closeHealthProofPool();
    await scoped?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
    mock.reset();
  });

  function schedulerRequest(token: string) {
    return new Request("https://control.example.invalid/api/cron/exomem-health-control", {
      headers: { authorization: `Bearer ${token}` },
    }) as import("next/server").NextRequest;
  }
  async function finalProof(success: boolean, startedAt: Date, checkedAt = new Date()) {
    await store.saveHealthProof({
      component: "control",
      runId: randomUUID(),
      startedAt,
      checkedAt,
      success,
    });
  }
  async function expectPublic(handler: () => Promise<Response>, ok: boolean) {
    const response = await handler();
    assert.equal(response.status, ok ? 200 : 503);
    assert.deepEqual(await response.json(), { ok });
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  }

  async function alarm(
    alert: string,
    active: boolean,
    minutesAgo: number,
    { mail = "delivered", job = "cells" } = {}
  ) {
    const { rows } = await scoped.query<{ received_at: Date }>(
      `INSERT INTO exomem_hosted_alert_transitions
         (transition_id, job, alert, active, received_at, notification_state, notified_at, suppressed)
       VALUES ($1, $6, $2, $3, now() - make_interval(mins => $4), $5,
               CASE WHEN $5 = 'delivered' THEN now() END, $5 = 'delivered')
       RETURNING received_at`,
      [randomUUID().replaceAll("-", "").repeat(2), alert, active, minutesAgo, mail, job]
    );
    return rows[0].received_at;
  }
  async function expectAlarmSince(since: Date) {
    const response = await alarms.GET();
    assert.equal(response.status, 503);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await response.json(), { ok: false, since: since.toISOString() });
  }

  it("says since when the newest active alarm lasts", async () => {
    await alarm("server-down", false, 60);
    await expectPublic(alarms.GET, true);
    const server = await alarm("server-down", true, 30);
    await expectAlarmSince(server);
    await alarm("server-down", true, 5); // the same alarm reported again is no news
    await expectAlarmSince(server);
    const backup = await alarm("backup-old", true, 4);
    await expectAlarmSince(backup);
    await alarm("backup-old", false, 3);
    await expectAlarmSince(server);
    await alarm("server-down", false, 2);
    await expectPublic(alarms.GET, true);
    await expectAlarmSince(await alarm("server-down", true, 1)); // it came back
  });

  it("leaves out the alarms that every deletion raises", async () => {
    await alarm("CELL_DELETION_PENDING:aaaa", true, 30, { job: "b2-key-watcher" });
    await alarm("CELL_DELETION_HIDDEN:aaaa", true, 20, { job: "b2-key-watcher" });
    await expectPublic(alarms.GET, true);
    await expectAlarmSince(await alarm("UNKNOWN_KEY", true, 40, { job: "b2-key-watcher" }));
  });

  it("counts an alarm email that did not go out", async () => {
    await alarm("server-down", false, 30, { mail: "pending" });
    await expectPublic(alarms.GET, true); // an email that still has its hour
    await expectAlarmSince(await alarm("backup-old", false, 90, { mail: "pending" }));
    await scoped.query("TRUNCATE exomem_hosted_alert_transitions");
    await expectAlarmSince(await alarm("server-down", false, 90, { mail: "failed" }));
    await scoped.query("TRUNCATE exomem_hosted_alert_transitions");
    await alarm("server-down", false, 2 * 24 * 60, { mail: "failed" });
    await alarm("backup-old", false, 5);
    await expectPublic(alarms.GET, true);
  });

  it("asks the database once for requests that arrive together, and again after that", async () => {
    const busy = async () => {
      const { rows } = await admin.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE application_name = 'exomem-functional-health' AND wait_event_type = 'Lock'`
      );
      return rows[0].count;
    };
    const lock = await scoped.connect();
    try {
      await lock.query("BEGIN; LOCK TABLE exomem_hosted_alert_transitions");
      const first = alarms.GET();
      const deadline = Date.now() + 400;
      while (!(await busy()) && Date.now() < deadline);
      const rest = [alarms.GET(), alarms.GET(), alarms.GET()];
      // Another reader still gets the pool's second connection.
      assert.equal(await store.readHealthProof("control"), null);
      assert.equal(await busy(), 1);
      await lock.query("COMMIT");
      for (const response of await Promise.all([first, ...rest]))
        assert.equal(response.status, 200);
    } finally {
      lock.release(true);
    }
    await expectAlarmSince(await alarm("server-down", true, 5));
  });

  it("gives no time when alarms cannot be read or the receiver refuses them", async () => {
    await expectAlarmSince(await alarm("server-down", true, 5));
    const digest = process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256;
    try {
      for (const unusable of [undefined, "", "a".repeat(63)]) {
        if (unusable === undefined) delete process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256;
        else process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256 = unusable;
        await expectPublic(alarms.GET, false);
      }
    } finally {
      process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256 = digest;
    }
    await scoped.query("ALTER TABLE exomem_hosted_alert_transitions RENAME TO alarms_away");
    try {
      await expectPublic(alarms.GET, false);
    } finally {
      await scoped.query("ALTER TABLE alarms_away RENAME TO exomem_hosted_alert_transitions");
    }
  });

  it("reports missing, stale and newer failed proofs without reviving an older late success", async () => {
    await expectPublic(control.GET, false);
    const old = new Date(Date.now() - 600_000);
    await finalProof(true, old, old);
    await expectPublic(control.GET, false);
    const earlier = new Date(Date.now() - 2_000);
    await finalProof(true, earlier);
    await expectPublic(control.GET, true);
    await finalProof(false, new Date(Date.now() - 1_000));
    await expectPublic(control.GET, false);
    await finalProof(true, earlier);
    await expectPublic(control.GET, false);
    assert.equal(
      (await scoped.query("SELECT success FROM exomem_health_proofs")).rows[0].success,
      false
    );
  });

  it("keeps concurrent same-time failures unavailable in both storage paths", async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      for (const component of ["control", "memory"] as const) {
        const successful = health.runFunctionalHealthCheck(component, async () => true);
        const failed = health.runFunctionalHealthCheck(component, async () => {
          await successful;
          return false;
        });
        assert.deepEqual(await Promise.all([successful, failed]), [true, false]);
        const proof = await store.readHealthProof(component);
        assert.equal(proof?.success, false);
        await expectPublic(() => health.functionalHealthResponse(component), false);
        await store.saveHealthProof(proof!);
        assert.deepEqual(await store.readHealthProof(component), proof);
      }
    } finally {
      context.mock.timers.reset();
    }
  });

  it("rejects inconsistent timestamps and treats future observations as unavailable", async () => {
    await assert.rejects(
      scoped.query(
        "INSERT INTO exomem_health_proofs VALUES ('control', $1, now(), now() - interval '1 second', true)",
        [randomUUID()]
      )
    );
    const future = new Date(Date.now() + 60_000);
    await finalProof(true, future, future);
    await expectPublic(control.GET, false);
  });

  it("rejects unauthorized checks before sends or writes; authorized control proves the fresh round trip", async () => {
    assert.equal((await controlJob.GET(schedulerRequest("wrong"))).status, 401);
    assert.equal((await emailJob.GET(schedulerRequest("wrong"))).status, 401);
    assert.equal(sends, 0);
    assert.equal(
      (await scoped.query("SELECT count(*)::int AS n FROM exomem_health_proofs")).rows[0].n,
      0
    );
    assert.equal((await controlJob.GET(schedulerRequest("synthetic-scheduler"))).status, 200);
    await expectPublic(control.GET, true);
  });

  it("records email provider acceptance only with its identifier, then exposes a newer failure", async () => {
    // A repeat inside the start flow's 15-minute window queues nothing new, so each run starts with an empty outbox.
    const runWith = async (answer: { success: boolean; messageId?: string }) => {
      await scoped.query("DELETE FROM exomem_email_outbox");
      accepted = answer;
      return (await emailJob.GET(schedulerRequest("synthetic-scheduler"))).status;
    };
    assert.equal(await runWith({ success: true, messageId: "synthetic-id" }), 200);
    await expectPublic(email.GET, true);
    assert.equal(await runWith({ success: true }), 503);
    await expectPublic(email.GET, false);
    assert.equal(recipient, "canary@example.invalid");
    assert.equal(await runWith({ success: false, messageId: "failed-id" }), 503);
    await expectPublic(email.GET, false);
    assert.equal(sends, 3);
    const row = (await scoped.query("SELECT * FROM exomem_health_proofs")).rows[0];
    assert.deepEqual(Object.keys(row).sort(), [
      "checked_at",
      "component",
      "run_id",
      "started_at",
      "success",
    ]);
  });

  it("cancels blocked reads and exhausted acquisition under one second, leaving no blocked query", async () => {
    await finalProof(true, new Date(Date.now() - 1_000));
    const blocker = await scoped.connect();
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE exomem_health_proofs IN ACCESS EXCLUSIVE MODE");
    try {
      const started = performance.now();
      const responses = await Promise.all([control.GET(), control.GET(), control.GET()]);
      assert.ok(performance.now() - started < 1_000);
      for (const response of responses) {
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { ok: false });
      }
      // The server ends a cancelled query a moment after the client gave it up.
      const activeQueries = async () => {
        const pending = await scoped.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'exomem-functional-health' AND state = 'active'"
        );
        return pending.rows[0].n as number;
      };
      const deadline = Date.now() + 500;
      while ((await activeQueries()) > 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(await activeQueries(), 0);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await expectPublic(control.GET, true);
  });

  it("limits the runner grant to memory proof and rejects invalid database input", async () => {
    const role = `health_runner_${randomUUID().replaceAll("-", "")}`;
    const client = await scoped.connect();
    await admin.query(`CREATE ROLE "${role}"`);
    await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
    await scoped.query(
      `GRANT EXECUTE ON FUNCTION exomem_record_memory_health_proof(uuid, timestamptz, timestamptz, boolean) TO "${role}"`
    );
    try {
      await client.query(`SET ROLE "${role}"`);
      await assert.rejects(client.query("SELECT * FROM exomem_health_proofs"), { code: "42501" });
      await assert.rejects(
        client.query(
          "INSERT INTO exomem_health_proofs VALUES ('control', $1, now(), now(), true)",
          [randomUUID()]
        ),
        { code: "42501" }
      );
      await assert.rejects(
        client.query(
          "SELECT exomem_record_memory_health_proof($1, now(), now() - interval '1 second', true)",
          [randomUUID()]
        ),
        { code: "22023" }
      );
      await assert.rejects(
        client.query(
          "SELECT exomem_record_memory_health_proof($1, now(), now() + interval '1 hour', true)",
          [randomUUID()]
        ),
        { code: "22023" }
      );
      await client.query("SELECT exomem_record_memory_health_proof($1, now(), now(), false)", [
        randomUUID(),
      ]);
      await client.query(
        "SELECT exomem_record_memory_health_proof($1, now() - interval '1 minute', now(), true)",
        [randomUUID()]
      );
      await client.query("RESET ROLE");
      const rows = (await scoped.query("SELECT component, success FROM exomem_health_proofs")).rows;
      assert.deepEqual(rows, [{ component: "memory", success: false }]);
    } finally {
      await client.query("RESET ROLE");
      client.release();
      await admin.query(`DROP OWNED BY "${role}"`);
      await admin.query(`DROP ROLE "${role}"`);
    }
  });

  it("exposes the gateway memory proof while direct pod probes remain green", async () => {
    const { createGatewayServer } = await import("../../../exomem-gateway/server");
    const server = createGatewayServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    try {
      await expectPublic(() => fetch(`${url}/healthz/canary`), false);
      // The check runs every 15 minutes: a proof outlives two missed runs and not a third.
      for (const [minutes, healthy] of [
        [46, false],
        [44, true],
      ] as const) {
        const at = new Date(Date.now() - minutes * 60_000);
        await store.saveHealthProof({
          component: "memory",
          runId: randomUUID(),
          startedAt: at,
          checkedAt: at,
          success: true,
        });
        await expectPublic(() => fetch(`${url}/healthz/canary`), healthy);
      }
      await store.saveHealthProof({
        component: "memory",
        runId: randomUUID(),
        startedAt: new Date(Date.now() - 1000),
        checkedAt: new Date(),
        success: true,
      });
      await expectPublic(() => fetch(`${url}/healthz/canary`), true);
      await store.saveHealthProof({
        component: "memory",
        runId: randomUUID(),
        startedAt: new Date(),
        checkedAt: new Date(),
        success: false,
      });
      await expectPublic(() => fetch(`${url}/healthz/canary`), false);
      for (const path of ["/healthz", "/readyz"])
        assert.equal((await fetch(`${url}${path}`)).status, 200);
      assert.equal((await fetch(`${url}/healthz/canary`, { method: "POST" })).status, 404);
      assert.equal(sends, 0);
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  it("caps email freshness at one hour and rejects invalid freshness configuration", async () => {
    process.env.EXOMEM_HEALTH_EMAIL_FRESHNESS_SECONDS = "7200";
    assert.equal(health.healthFreshnessSeconds("email"), 3600);
    process.env.EXOMEM_HEALTH_EMAIL_FRESHNESS_SECONDS = "invalid";
    await expectPublic(email.GET, false);
    delete process.env.EXOMEM_HEALTH_EMAIL_FRESHNESS_SECONDS;
  });
});
