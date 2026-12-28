import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it, mock } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { randomCloudCellId } from "../cloud-admission";
import {
  handleHomeSourceConnectionRequest,
  handleSourceConnectionLookupRequest,
} from "../cloud-home-source-connection";
import { findCloudOAuthAccessToken } from "../cloud-oauth";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { digestSecret, generateExternalToken } from "../security";
import { connectSource, findSourceConnectionIdentifier } from "../source-connections";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Home's ListenBrainz connection and the broker's lookup against real PostgreSQL. ListenBrainz and
// the gateway are stand-ins at the two HTTP boundaries, so nothing leaves this process.

process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const RESOURCE = "https://cloud.example.test/mcp/v1";
const HOME_PATH = "/api/exomem/cloud/home/source-connection";
const TOKEN = "invented-token-0f7c";
const ENV = {
  EXOMEM_CLOUD_MCP_URL: RESOURCE,
  EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
  EXOMEM_CLOUD_HOME_CHANNEL_ENABLED: "true",
  EXOMEM_CLOUD_SOURCE_CONNECTION_ALL_CELLS: "true",
};
const CONTRACT = JSON.parse(
  readFileSync(
    new URL("../../../../contracts/cloud-source-connection-v1.json", import.meta.url),
    "utf8"
  )
);

let pool: Pool;
let schema: string;

type Owner = { userId: string; tenantId: string; cellId: string; cookie: string; csrf: string };
type Row = {
  id: string;
  identifier: string;
  account: string;
  earlier_account: string | null;
  expires_at: Date;
  ended_at: Date | null;
};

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

async function owner(cell: { desired?: string } = {}): Promise<Owner> {
  const desired = cell.desired ?? "running";
  const user = await pool.query("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `listener-${randomUUID()}@example.test`,
  ]);
  const userId = user.rows[0].id;
  const tenant = await pool.query(
    "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running') RETURNING id",
    [userId]
  );
  const tenantId = tenant.rows[0].id;
  const cellId = randomCloudCellId();
  await pool.query(
    "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, $3)",
    [cellId, tenantId, desired]
  );
  await pool.query(
    "UPDATE exomem_cloud_cells SET ready = true, observed_state = $2, observed_image = $3 WHERE cell_id = $1",
    [cellId, desired, "registry.example.test/exomem@sha256:" + "a".repeat(64)]
  );
  const cookie = generateExternalToken();
  const csrf = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
    [userId, tenantId, digestSecret(cookie), digestSecret(csrf)]
  );
  return { userId, tenantId, cellId, cookie, csrf };
}

/** ListenBrainz for a test: `answer` is what validate-token says. */
function listenBrainz(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchProvider = (async (url: string | URL, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  }) as unknown as typeof fetch;
  return { fetchProvider, calls };
}
const named = (account: string) =>
  listenBrainz(() =>
    Response.json({ code: 200, message: "Token valid.", valid: true, user_name: account })
  );

/** The gateway and the cell for a test: `answer` is the tool's structured content. */
function cell(
  answer: () => unknown = () => ({
    outcome: CONTRACT.home_call.answers["schedule saved"].outcome,
  })
) {
  const calls: { name: string; arguments: unknown; tenantId: string; body: string }[] = [];
  const fetchCell = (async (_url: string, init: RequestInit) => {
    const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
    const access = await findCloudOAuthAccessToken(digestSecret(bearer), [RESOURCE]);
    if (!access) return Response.json({ error: "ACCESS_TOKEN_INVALID" }, { status: 401 });
    const body = String(init.body);
    const request = JSON.parse(body);
    calls.push({ ...request.params, tenantId: access.tenantId, body });
    const result = answer();
    if (result instanceof Response) return result;
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: { isError: false, structuredContent: result, content: [] },
    });
  }) as unknown as typeof fetch;
  return { fetchCell, calls };
}
const refusing = (code: string) => cell(() => ({ success: false, error: { code } }));

/** Moves the end of a person's connections, as time does. */
const expire = (who: Owner, interval: string) =>
  pool.query(
    "UPDATE exomem_source_connections SET created_at = now() - interval '1 year', expires_at = now() + $2::interval WHERE tenant_id = $1",
    [who.tenantId, interval]
  );

type Doubles = {
  fetchProvider?: typeof fetch;
  fetchCell?: typeof fetch;
  env?: Record<string, string | undefined>;
};

async function home(
  who: Owner,
  body: unknown,
  doubles: Doubles = {},
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await handleHomeSourceConnectionRequest(
    new Request(`https://app.example.test${HOME_PATH}`, {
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
    {
      env: ENV,
      fetchProvider: (async () => assert.fail("ListenBrainz was asked")) as typeof fetch,
      fetchCell: (async () => assert.fail("the cell was called")) as typeof fetch,
      ...doubles,
    }
  );
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text };
}

const connect = (who: Owner, account: string, more: Record<string, unknown> = {}) =>
  home(
    who,
    { action: "connect", token: TOKEN, ...more },
    { fetchProvider: named(account).fetchProvider, fetchCell: cell().fetchCell }
  );

async function rows(who: Owner): Promise<Row[]> {
  const result = await pool.query(
    "SELECT * FROM exomem_source_connections WHERE tenant_id = $1 ORDER BY created_at",
    [who.tenantId]
  );
  return result.rows;
}

async function lookup(body: unknown, address = "192.0.2.10") {
  const response = await handleSourceConnectionLookupRequest(
    new Request("https://app.example.test/api/exomem/cloud/source-connections/lookup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": address },
      body: JSON.stringify(body),
    })
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("Source connections PostgreSQL boundary", { skip: !databaseUrl }, () => {
  before(async () => {
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    schema = `source_connections_it_${randomUUID().replaceAll("-", "")}`;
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

  describe("connecting", () => {
    it("asks ListenBrainz once, keeps the account name and starts the first fetch", async () => {
      const who = await owner();
      const provider = named("invented-listener");
      const served = cell();
      const answer = await home(
        who,
        { action: "connect", token: `  ${TOKEN}\n` },
        { fetchProvider: provider.fetchProvider, fetchCell: served.fetchCell }
      );
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.body.state, "connected");
      assert.equal(answer.body.fetch, "started");
      assert.equal(
        (answer.body.connection as Record<string, unknown>).account,
        "invented-listener"
      );

      assert.equal(provider.calls.length, 1);
      const [{ url, init }] = provider.calls;
      const sent = new Headers(init.headers);
      assert.equal(url, "https://api.listenbrainz.org/1/validate-token");
      assert.equal(sent.get("authorization"), `Token ${TOKEN}`);
      assert.match(sent.get("user-agent")!, /^Evermatter-Home\/\d+ \(\S+@\S+\)$/);
      assert.equal(init.redirect, "error");

      assert.equal(served.calls.length, 1);
      assert.equal(served.calls[0].tenantId, who.tenantId);
      assert.equal(served.calls[0].name, CONTRACT.home_call.tool);
      assert.deepEqual(served.calls[0].arguments, CONTRACT.home_call.arguments);
      const [row] = await rows(who);
      assert.equal(row.account, "invented-listener");
      assert.match(row.identifier, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(row.ended_at, null);
      assert.ok(!answer.text.includes(row.identifier), "the browser never gets the identifier");
      assert.equal(await findSourceConnectionIdentifier(who.tenantId), row.identifier);
    });

    it("keeps the token out of every answer, log, row and URL, and out of the call to the cell", async (t) => {
      const logged: string[] = [];
      for (const method of ["log", "info", "warn", "error", "debug"] as const) {
        t.mock.method(console, method, (...args: unknown[]) => {
          logged.push(
            args
              .map((arg) => (arg instanceof Error ? `${arg.stack}` : JSON.stringify(arg)))
              .join(" ")
          );
        });
      }
      const who = await owner();
      const served = cell();
      const providers = [
        named("invented-listener"),
        listenBrainz(() => Response.json({ valid: false, message: TOKEN })),
        listenBrainz(() => new Response(TOKEN, { status: 500 })),
        listenBrainz(() => Promise.reject(new Error(`could not send ${TOKEN}`))),
      ];
      for (const provider of providers) {
        const answer = await home(
          who,
          { action: "connect", token: TOKEN },
          { fetchProvider: provider.fetchProvider, fetchCell: served.fetchCell }
        );
        assert.ok(!answer.text.includes(TOKEN));
        assert.ok(!provider.calls[0].url.includes(TOKEN));
      }
      // A body of the wrong shape is refused without an echo of what it held.
      const wrong = await home(who, { action: "connect", token: TOKEN, extra: TOKEN });
      assert.equal(wrong.status, 400);
      assert.ok(!wrong.text.includes(TOKEN));

      assert.ok(!logged.join("\n").includes(TOKEN));
      assert.ok(!served.calls.some((call) => call.body.includes(TOKEN)));
      const tables = await pool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'",
        [schema]
      );
      for (const { table_name } of tables.rows) {
        const found = await pool.query(
          `SELECT count(*)::int AS n FROM "${schema}"."${table_name}" AS held WHERE to_jsonb(held)::text LIKE $1`,
          [`%${TOKEN}%`]
        );
        assert.equal(found.rows[0].n, 0, `${table_name} holds the token`);
      }
    });

    it("refuses an account name from the browser and makes nothing", async () => {
      const who = await owner();
      for (const name of ["account", "user_name"]) {
        const answer = await home(who, { action: "connect", token: TOKEN, [name]: "a-stranger" });
        assert.equal(answer.status, 400);
      }
      assert.deepEqual(await rows(who), []);
    });

    it("says that the token was refused, and makes nothing", async () => {
      const who = await owner();
      for (const refusal of [
        () => Response.json({ code: 200, message: "Token invalid.", valid: false }),
        () => Response.json({ code: 401 }, { status: 401 }),
      ]) {
        const answer = await home(
          who,
          { action: "connect", token: TOKEN },
          { fetchProvider: listenBrainz(refusal).fetchProvider }
        );
        assert.deepEqual(answer.body, { state: "token_refused" });
      }
      // Text that cannot be a token is refused without asking ListenBrainz.
      for (const token of ["", "two words", "line\nbreak", "tøken"]) {
        const answer = await home(who, { action: "connect", token });
        assert.deepEqual(answer.body, { state: "token_refused" });
      }
      assert.deepEqual(await rows(who), []);
    });

    it("says that ListenBrainz gave no answer, and makes nothing", async () => {
      const failures = [
        () => new Response("down", { status: 503 }),
        () => Response.json({ code: 429 }, { status: 429 }),
        () => new Response("<html>", { status: 200 }),
        () => Response.json({ valid: true }),
        () => Response.json({ valid: true, user_name: "two\nlines" }),
        () => Response.json({ valid: true, user_name: "x".repeat(257) }),
        () => Promise.reject(new Error("connection reset")),
      ];
      const who = await owner();
      for (const failure of failures) {
        const answer = await home(
          who,
          { action: "connect", token: TOKEN },
          { fetchProvider: listenBrainz(failure).fetchProvider }
        );
        assert.deepEqual(answer.body, { state: "no_answer" });
      }
      assert.deepEqual(await rows(who), []);
    });

    it("limits how often one person can have a token checked", async () => {
      const who = await owner();
      const provider = listenBrainz(() => Response.json({ valid: false }));
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 11; attempt += 1) {
        statuses.push(
          (
            await home(
              who,
              { action: "connect", token: TOKEN },
              { fetchProvider: provider.fetchProvider }
            )
          ).status
        );
      }
      assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
      assert.equal(provider.calls.length, 10);
    });

    it("refuses a post without the page's proof, before ListenBrainz is asked", async () => {
      const who = await owner();
      const answer = await home(
        who,
        { action: "connect", token: TOKEN },
        {},
        { "x-exomem-csrf": "forged" }
      );
      assert.equal(answer.status, 403);
      assert.deepEqual(await rows(who), []);
    });

    it("keeps one live connection when two requests arrive at once", async () => {
      const who = await owner();
      const answers = await Promise.all([
        connect(who, "invented-listener"),
        connect(who, "invented-listener"),
      ]);
      for (const answer of answers) assert.equal(answer.body.state, "connected", answer.text);
      const made = await rows(who);
      assert.equal(made.length, 1);
      assert.equal(made[0].ended_at, null);
    });

    it("refuses an account that is being deleted, or that another person owns", async () => {
      const who = await owner();
      const stranger = await owner();
      assert.deepEqual(
        await connectSource({ tenantId: who.tenantId, userId: stranger.userId }, "invented-name"),
        { kind: "account_closed" }
      );
      await pool.query("UPDATE exomem_tenants SET status = 'deletion_pending' WHERE id = $1", [
        who.tenantId,
      ]);
      assert.deepEqual(await connectSource(who, "invented-name"), { kind: "account_closed" });
      assert.deepEqual(await rows(who), []);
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
      assert.equal((await home(who, undefined)).status, 404);
      for (const change of [
        { action: "connect", token: TOKEN },
        { action: "start" },
        { action: "disconnect" },
      ]) {
        assert.equal((await home(who, change)).status, 403, change.action);
      }
      assert.deepEqual(await rows(who), []);
    });
  });

  describe("connecting the same account again", () => {
    it("keeps the identifier, so a cell that does not answer still has a working schedule", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      await expire(who, "1 day");
      const [before] = await rows(who);
      const again = await home(
        who,
        { action: "connect", token: TOKEN },
        {
          fetchProvider: named("invented-listener").fetchProvider,
          fetchCell: cell(() => Response.json({ error: "CELL_NOT_READY" }, { status: 503 }))
            .fetchCell,
        }
      );
      assert.equal(again.body.state, "connected", again.text);
      const after = await rows(who);
      assert.equal(after.length, 1);
      assert.equal(after[0].identifier, before.identifier);
      assert.equal(after[0].ended_at, null);
      const days = (after[0].expires_at.getTime() - Date.now()) / 86_400_000;
      assert.ok(days > 364, `runs ${days} days longer`);
      assert.equal((await lookup({ connection: before.identifier })).body.live, true);
    });

    it("takes another letter case as the same account, and keeps the provider's spelling", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const [before] = await rows(who);
      const again = await connect(who, "Invented-Listener");
      assert.equal(again.body.state, "connected", again.text);
      const after = await rows(who);
      assert.equal(after.length, 1);
      assert.equal(after[0].identifier, before.identifier);
      assert.equal(after[0].account, "Invented-Listener");
      assert.equal(after[0].earlier_account, null);
    });

    it("asks nothing about another letter case after the connection ended", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      await home(who, { action: "disconnect" });
      const again = await connect(who, "INVENTED-listener");
      assert.equal(again.body.state, "connected", again.text);
      const [, made] = await rows(who);
      assert.equal(made.account, "INVENTED-listener");
      assert.equal(made.earlier_account, null);
    });

    it("makes a new identifier when the broker may keep an answer that says it has run out", async () => {
      for (const left of ["5 minutes", "-1 minute"]) {
        const who = await owner();
        await connect(who, "invented-listener");
        await expire(who, left);
        await connect(who, "invented-listener");
        const made = await rows(who);
        assert.equal(made.length, 2, left);
        assert.notEqual(made[0].ended_at, null);
        assert.notEqual(made[1].identifier, made[0].identifier);
      }
    });

    it("ends the connection when the cell refuses it", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const answer = await home(
        who,
        { action: "connect", token: TOKEN },
        {
          fetchProvider: named("invented-listener").fetchProvider,
          fetchCell: refusing("CONNECTED_SOURCE_NEEDS_STORE").fetchCell,
        }
      );
      assert.deepEqual(answer.body, { state: "after_move" });
      assert.notEqual((await rows(who))[0].ended_at, null);
    });
  });

  describe("a new account name", () => {
    for (const last of ["live", "ended"] as const) {
      it(`asks before anything is made when the last connection is ${last}`, async () => {
        const who = await owner();
        await connect(who, "first-name");
        if (last === "ended") await home(who, { action: "disconnect" });
        const before = await rows(who);

        const asked = await home(
          who,
          { action: "connect", token: TOKEN },
          { fetchProvider: named("second-name").fetchProvider }
        );
        assert.equal(asked.body.state, "question");
        assert.equal(asked.body.previousAccount, "first-name");
        assert.equal(asked.body.account, "second-name");
        assert.deepEqual(await rows(who), before, "the question makes and ends nothing");

        const answered = await connect(who, "second-name", { confirm: asked.body.question });
        assert.equal(answered.body.state, "connected", answered.text);
        const made = await rows(who);
        assert.equal(made.length, 2);
        assert.equal(made[1].earlier_account, "first-name");
        assert.notEqual(made[0].ended_at, null);
        assert.notEqual(made[1].identifier, made[0].identifier);

        // The same account again asks nothing and still carries the earlier name.
        const again = await connect(who, "second-name");
        assert.equal(again.body.state, "connected");
        const kept = await rows(who);
        assert.equal(kept.length, 2);
        assert.equal(kept[1].earlier_account, "first-name");
      });
    }

    it("counts a yes only for the account that the question named", async () => {
      const who = await owner();
      await connect(who, "first-name");
      const asked = await connect(who, "second-name");
      const other = await connect(who, "third-name", { confirm: asked.body.question });
      assert.equal(other.body.state, "question");
      assert.equal(other.body.account, "third-name");
      assert.equal((await rows(who)).length, 1);
    });

    it("counts a yes only for the connection that the question was about", async () => {
      const who = await owner();
      await connect(who, "first-name");
      const asked = await connect(who, "second-name");
      await home(who, { action: "disconnect" });
      await connect(who, "first-name");
      const late = await connect(who, "second-name", { confirm: asked.body.question });
      assert.equal(late.body.state, "question", late.text);
      assert.notEqual(late.body.question, asked.body.question);
      assert.equal((await rows(who)).length, 2);
    });
  });

  describe("the first fetch", () => {
    it("keeps the connection and says that the fetch has not started when the cell does not take it", async () => {
      const failures = [
        () => Response.json({ error: "CELL_NOT_READY" }, { status: 503 }),
        () => ({ outcome: "retry_later" }),
        // Only the contract's own answer says that the schedule is stored.
        () => ({ outcome: "another-answer" }),
      ];
      for (const failure of failures) {
        const who = await owner();
        const answer = await home(
          who,
          { action: "connect", token: TOKEN },
          {
            fetchProvider: named("invented-listener").fetchProvider,
            fetchCell: cell(failure).fetchCell,
          }
        );
        assert.equal(answer.body.state, "connected", answer.text);
        assert.equal(answer.body.fetch, "not_started");
        assert.equal((await rows(who))[0].ended_at, null);
      }
    });

    it("keeps the connection, and says that the fetch waits, while the cell takes no writes", async () => {
      const who = await owner({ desired: "read_only" });
      const asked = cell();
      const connecting = { action: "connect", token: TOKEN };
      const { fetchProvider } = named("invented-listener");
      const answer = await home(who, connecting, { fetchProvider, fetchCell: asked.fetchCell });
      assert.equal(answer.body.fetch, "waits", answer.text);
      assert.equal(asked.calls.length, 0);
      // A cell can also turn read-only after the database was read.
      for (const code of ["CLOUD_CELL_READ_ONLY", "CLOUD_CELL_REKEYING", "VAULT_READ_ONLY"]) {
        const other = await owner();
        const { fetchCell } = refusing(code);
        const refused = await home(other, connecting, { fetchProvider, fetchCell });
        assert.equal(refused.body.fetch, "waits", `${code}: ${refused.text}`);
        assert.equal((await rows(other))[0].ended_at, null);
      }
    });

    it("limits how often one person can start the fetch again", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const served = cell();
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 11; attempt += 1) {
        const answer = await home(who, { action: "start" }, { fetchCell: served.fetchCell });
        statuses.push(answer.status);
      }
      assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
      assert.equal(served.calls.length, 10);
    });

    it("does not call a stopped cell, and starts again when the person asks", async () => {
      const who = await owner({ desired: "stopped" });
      const stopped = cell();
      const answer = await home(
        who,
        { action: "connect", token: TOKEN },
        {
          fetchProvider: named("invented-listener").fetchProvider,
          fetchCell: stopped.fetchCell,
        }
      );
      assert.equal(stopped.calls.length, 0);
      assert.equal(answer.body.state, "connected", answer.text);
      assert.equal(answer.body.fetch, "waits");
      await pool.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'running', observed_state = 'running', ready = true WHERE cell_id = $1",
        [who.cellId]
      );
      const served = cell();
      const started = await home(who, { action: "start" }, { fetchCell: served.fetchCell });
      assert.equal(started.body.state, "connected", started.text);
      assert.equal(started.body.fetch, "started");
      assert.equal(served.calls.length, 1);
      assert.equal((await rows(who)).length, 1, "starting again makes no new connection");
    });

    it("leaves no connection behind for a vault that still keeps its collections as files", async () => {
      const who = await owner();
      const answer = await home(
        who,
        { action: "connect", token: TOKEN },
        {
          fetchProvider: named("first-name").fetchProvider,
          fetchCell: refusing("CONNECTED_SOURCE_NEEDS_STORE").fetchCell,
        }
      );
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, { state: "after_move" });
      assert.deepEqual(await rows(who), []);
      assert.equal(await findSourceConnectionIdentifier(who.tenantId), null);
      assert.deepEqual((await home(who, undefined)).body, { state: "not_connected" });
      // Nothing was connected, so another account after the move is no new name.
      assert.equal((await connect(who, "second-name")).body.state, "connected");
    });

    for (const [code, state] of [
      ["CONNECTED_SOURCE_NEEDS_STORE", "after_move"],
      ["CONNECTED_SOURCE_TITLE_TAKEN", "title_taken"],
      ["CONNECTED_SOURCE_FIELDS_MISSING", "title_taken"],
      ["CONNECTED_SOURCE_FIELDS_MISMATCH", "title_taken"],
      ["CONNECTED_SOURCE_IMPORT_TAKEN", "title_taken"],
      ["COLLECTION_AMBIGUOUS", "title_twice"],
      ["CONNECTED_SOURCE_ACCOUNT_CHANGED", "other_account"],
      ["CONNECTED_SOURCE_OFF", "not_available"],
    ]) {
      it(`leaves no live connection after ${code}`, async () => {
        const who = await owner();
        const { fetchCell } = refusing(code);
        const { fetchProvider } = named("first-name");
        const connecting = { action: "connect", token: TOKEN };
        const answer = await home(who, connecting, { fetchProvider, fetchCell });
        assert.deepEqual(answer.body, { state });
        assert.deepEqual(await rows(who), []);
        if (code === "CONNECTED_SOURCE_OFF") return;

        await connect(who, "first-name");
        const started = await home(who, { action: "start" }, { fetchCell });
        assert.deepEqual(started.body, { state });
        assert.equal(await findSourceConnectionIdentifier(who.tenantId), null);
      });
    }

    for (const code of [
      "QUERY_BUSY",
      "COLLECTION_STORE_UNAVAILABLE",
      "A_LATER_CODE",
      "constructor",
    ]) {
      it(`keeps the connection after ${code}, which can pass`, async () => {
        const who = await owner();
        const { fetchCell } = refusing(code);
        const { fetchProvider } = named("first-name");
        const connecting = { action: "connect", token: TOKEN };
        const first = await home(who, connecting, { fetchProvider, fetchCell });
        assert.equal(first.body.state, "connected", first.text);
        assert.equal(first.body.fetch, "not_started");
        const identifier = await findSourceConnectionIdentifier(who.tenantId);
        assert.ok(identifier);
        for (const change of [{ action: "start" }, connecting]) {
          const answer = await home(who, change, { fetchProvider, fetchCell });
          assert.equal(answer.body.fetch, "not_started", answer.text);
          assert.equal(await findSourceConnectionIdentifier(who.tenantId), identifier);
        }
      });
    }

    it("keeps a connection that was there before the platform turned the source off", async () => {
      const who = await owner();
      await connect(who, "first-name");
      const identifier = await findSourceConnectionIdentifier(who.tenantId);
      const { fetchCell } = refusing("CONNECTED_SOURCE_OFF");
      const { fetchProvider } = named("first-name");
      for (const change of [{ action: "start" }, { action: "connect", token: TOKEN }]) {
        const answer = await home(who, change, { fetchProvider, fetchCell });
        assert.equal(answer.body.state, "connected", answer.text);
        assert.equal(answer.body.fetch, "off");
        assert.equal(await findSourceConnectionIdentifier(who.tenantId), identifier);
      }
    });
  });

  describe("reading and disconnecting", () => {
    it("ends the connection for the gateway and the broker, and it stays ended", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const [{ identifier }] = await rows(who);
      assert.deepEqual((await home(who, { action: "disconnect" })).body, {
        state: "not_connected",
      });
      assert.equal(await findSourceConnectionIdentifier(who.tenantId), null);
      assert.deepEqual((await lookup({ connection: identifier })).body, { live: false });
      assert.deepEqual((await home(who, { action: "start" })).body, { state: "not_connected" });
      assert.deepEqual((await home(who, undefined)).body, { state: "not_connected" });
    });

    it("never answers a failed read as not connected", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const working = taggedSql(pool);
      const silent = mock.method(console, "error", () => undefined);
      __setExomemSqlForTests(async (strings, ...values) => {
        if (strings.join("").includes("open-source-connection")) throw new Error("database down");
        return working(strings, ...values);
      });
      try {
        const answer = await home(who, undefined);
        assert.equal(answer.status, 500);
        assert.ok(!answer.text.includes("not_connected"));
      } finally {
        __setExomemSqlForTests(working);
        silent.mock.restore();
      }
    });

    it("says when a connection ran out or runs out within 30 days", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      assert.equal((await home(who, undefined)).body.expiresSoon, false);
      await expire(who, "29 days");
      assert.equal((await home(who, undefined)).body.expiresSoon, true);
      await expire(who, "-1 minute");
      assert.deepEqual((await home(who, undefined)).body, {
        state: "expired",
        account: "invented-listener",
      });
      assert.equal(await findSourceConnectionIdentifier(who.tenantId), null);
      const renewed = await connect(who, "invented-listener");
      assert.equal(renewed.body.state, "connected");
    });
  });

  describe("the setting", () => {
    const OFF = { ...ENV, EXOMEM_CLOUD_SOURCE_CONNECTION_ALL_CELLS: undefined };

    it("is off by default: Home reads 404 and connects nothing", async () => {
      const who = await owner();
      assert.equal((await home(who, undefined, { env: OFF })).status, 404);
      const answer = await home(who, { action: "connect", token: TOKEN }, { env: OFF });
      assert.equal(answer.status, 404);
      assert.deepEqual(await rows(who), []);
    });

    it("opens for a cell that it names and for no other", async () => {
      const [inside, outside] = [await owner(), await owner()];
      const env = {
        ...OFF,
        EXOMEM_CLOUD_SOURCE_CONNECTION_CELL_IDS: JSON.stringify([inside.cellId]),
      };
      assert.equal((await home(inside, undefined, { env })).status, 200);
      assert.equal((await home(outside, undefined, { env })).status, 404);
    });

    it("stays off, and says so by name only, when the list cannot be read", async (t) => {
      const warn = t.mock.method(console, "warn", () => undefined);
      const who = await owner();
      const env = { ...OFF, EXOMEM_CLOUD_SOURCE_CONNECTION_CELL_IDS: "not a list" };
      assert.equal((await home(who, undefined, { env })).status, 404);
      const logged = JSON.stringify(warn.mock.calls.map((call) => call.arguments));
      assert.match(logged, /EXOMEM_CLOUD_SOURCE_CONNECTION_CELL_IDS/);
      assert.doesNotMatch(logged, /not a list/);
    });

    it("lets a person end a connection after it was turned off", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const read = await home(who, undefined, { env: OFF });
      assert.equal(read.body.state, "connected");
      assert.equal(read.body.offered, false);
      assert.equal((await home(who, { action: "disconnect" }, { env: OFF })).status, 200);
      assert.equal(await findSourceConnectionIdentifier(who.tenantId), null);
    });
  });

  describe("the broker's lookup", () => {
    it("answers a live connection in the contract's shape", async () => {
      const who = await owner();
      await connect(who, "first-name");
      const asked = await connect(who, "second-name");
      await connect(who, "second-name", { confirm: asked.body.question });
      const live = (await rows(who)).find((row) => row.ended_at === null)!;
      const answer = await lookup({ connection: live.identifier });
      assert.equal(answer.status, CONTRACT.lookup.live.status);
      assert.deepEqual(
        Object.keys(answer.body).sort(),
        Object.keys(CONTRACT.lookup.live.body).sort()
      );
      const { expires_at, ...rest } = answer.body;
      assert.deepEqual(rest, {
        live: true,
        provider: CONTRACT.provider,
        account: "second-name",
        earlier_account: "first-name",
        cell: who.cellId,
      });
      assert.match(String(expires_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    });

    it("answers not live for an unknown, replaced, expired or leaving connection", async () => {
      const who = await owner();
      await connect(who, "first-name");
      const asked = await connect(who, "second-name");
      await connect(who, "second-name", { confirm: asked.body.question });
      const [replaced, current] = await rows(who);
      assert.deepEqual((await lookup({ connection: "z".repeat(43) })).body, { live: false });
      assert.deepEqual((await lookup({ connection: "short" })).body, { live: false });
      assert.deepEqual((await lookup({ connection: replaced.identifier })).body, { live: false });
      assert.equal((await lookup({ connection: current.identifier })).body.live, true);
      await pool.query("UPDATE exomem_tenants SET status = 'deletion_pending' WHERE id = $1", [
        who.tenantId,
      ]);
      assert.deepEqual((await lookup({ connection: current.identifier })).body, { live: false });
    });

    it("answers another status, never not live, when it could not tell", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const [{ identifier }] = await rows(who);
      const silent = mock.method(console, "error", () => undefined);
      __setExomemSqlForTests(async () => {
        throw new Error("database down");
      });
      try {
        const answer = await lookup({ connection: identifier });
        assert.equal(answer.status, 500);
        assert.equal("live" in answer.body, false);
        assert.ok(!JSON.stringify(silent.mock.calls.map((c) => c.arguments)).includes(identifier));
      } finally {
        __setExomemSqlForTests(taggedSql(pool));
        silent.mock.restore();
      }
      for (const body of [{}, { connection: 7 }, { connection: identifier, account: "x" }]) {
        assert.equal((await lookup(body)).status, 400);
      }
    });

    it("answers 503, never not live, while no cell serves the person", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const [{ identifier }] = await rows(who);
      await pool.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
        [who.cellId]
      );
      const answer = await lookup({ connection: identifier });
      assert.equal(answer.status, 503);
      assert.equal("live" in answer.body, false);
    });

    it("limits misses for one address and never a live connection", async () => {
      const who = await owner();
      await connect(who, "invented-listener");
      const [{ identifier }] = await rows(who);
      const address = "192.0.2.77";
      const statuses = new Set<number>();
      for (let batch = 0; batch < 31; batch += 1) {
        const answers = await Promise.all(
          Array.from({ length: 20 }, () => lookup({ connection: "y".repeat(43) }, address))
        );
        for (const answer of answers) statuses.add(answer.status);
      }
      assert.ok(statuses.has(429), "a miss over the limit is not answered as not live");
      assert.equal((await lookup({ connection: identifier }, address)).body.live, true);
    });
  });
});
