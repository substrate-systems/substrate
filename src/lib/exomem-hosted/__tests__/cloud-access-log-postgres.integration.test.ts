import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { randomCloudCellId } from "../cloud-admission";
import { handleAccessLogRequest, issueLogRecovery } from "../cloud-access-log";
import { recordCellDeletionGrant, signCloudDeletionGrant } from "../cloud-deletion-grants";
import { handleCloudExportsRequest } from "../cloud-exports";
import { handleCloudImportRequest } from "../cloud-import-http";
import { signCloudOperationGrant } from "../cloud-operation-grants";
import { ACCESS_LOG_SESSION_COOKIE } from "../renamed-cookies";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  findExomemSessionByDigest,
  withExomemTransaction,
  type ExomemSql,
} from "../db";
import { digestSecret, generateExternalToken } from "../security";
import { resolveCloudOwnerPrincipal } from "../cloud-owner-principal";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
let pool: Pool;
let schema: string;
function sqlFor(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const text = strings.reduce(
      (text, part, index) => text + (index ? `$${index}` : "") + part,
      ""
    );
    const result = await client.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}
async function owner(cell: string) {
  const user = (
    await pool.query("INSERT INTO exomem_users(email) VALUES($1) RETURNING id", [
      `${randomUUID()}@example.test`,
    ])
  ).rows[0].id;
  const tenant = (
    await pool.query(
      "INSERT INTO exomem_tenants(owner_user_id,status,desired_state) VALUES($1,'active','running') RETURNING id",
      [user]
    )
  ).rows[0].id;
  await pool.query(
    "INSERT INTO exomem_cloud_cells(cell_id,tenant_id,desired_state) VALUES($1,$2,'running')",
    [cell, tenant]
  );
  const session = generateExternalToken();
  const csrf = generateExternalToken();
  const sessionId = (
    await pool.query(
      "INSERT INTO exomem_sessions(user_id,tenant_id,session_digest,csrf_digest,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour') RETURNING id",
      [user, tenant, digestSecret(session), digestSecret(csrf)]
    )
  ).rows[0].id;
  return {
    user,
    tenant,
    cell,
    session,
    csrf,
    principal: { userId: user, tenantId: tenant, sessionId },
  };
}
async function waitUntilBlocked(fragment: string): Promise<void> {
  for (let waited = 0; ; waited += 1) {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1",
      [`%${fragment}%`]
    );
    if (rows[0].n > 0) return;
    assert.ok(waited < 1000, `${fragment} waits on a lock`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const RESOURCE = "https://cloud.example.test/mcp/v1";
function signingKey(): string {
  return generateKeyPairSync("ed25519")
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
}
/** An owner whose cell can export and import: a served image, a browser session and a CLI token. */
async function issuingOwner() {
  const who = await owner(randomCloudCellId());
  await pool.query(
    "UPDATE exomem_cloud_cells SET ready=true,observed_state='running',observed_image=$2 WHERE cell_id=$1",
    [who.cell, `registry.example.test/exomem@sha256:${"a".repeat(64)}`]
  );
  const scopes = ["exomem.read", "exomem.write"];
  const client = (
    await pool.query("SELECT id FROM exomem_oauth_clients WHERE client_id='exomem-cloud-cli'")
  ).rows[0].id;
  const grant = (
    await pool.query(
      "INSERT INTO exomem_oauth_grants(user_id,tenant_id,client_id,resource,scopes) VALUES($1,$2,$3,$4,$5) RETURNING id",
      [who.user, who.tenant, client, RESOURCE, scopes]
    )
  ).rows[0].id;
  const family = (
    await pool.query(
      "INSERT INTO exomem_oauth_token_families(grant_id,client_id,expires_at) VALUES($1,$2,now()+interval '1 day') RETURNING id",
      [grant, client]
    )
  ).rows[0].id;
  const bearer = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_oauth_access_tokens(access_digest,grant_id,family_id,client_id,resource,scopes,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 hour')",
    [digestSecret(bearer), grant, family, client, RESOURCE, scopes]
  );
  return { ...who, bearer };
}
function importRequest(bearer: string, action: string, body: unknown, id?: string) {
  return new Request(`https://app.example.test/api/exomem/cloud/imports${id ? `/${id}` : ""}`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
function ownerLog(session: string, query = "") {
  return handleAccessLogRequest(
    new Request(`http://app.example.test/api/exomem/cloud/access-log${query}`, {
      headers: { cookie: `exomem_session=${session}` },
    }),
    "read"
  );
}
/** Each issued entry as [kind, operation, signed, write path, time missing]. */
function issuedRows(view: { issued: Record<string, unknown>[] }) {
  return view.issued.map((entry) => [
    entry.kind,
    entry.operation_id,
    entry.signed,
    entry.write_path,
    entry.issued_at === null,
  ]);
}
function post(path: string, body: unknown, cookie?: string) {
  return new Request(`http://app.example.test${path}`, {
    method: "POST",
    headers: {
      host: "app.example.test",
      origin: "http://app.example.test",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("retained access log PostgreSQL workflow", { skip: !databaseUrl }, () => {
  before(async () => {
    process.env.EXOMEM_CONTROL_PLANE_KEY = randomBytes(32).toString("base64url");
    process.env.EXOMEM_CLOUD_ACCESS_LOG_ENABLED = "true";
    process.env.EXOMEM_ACCESS_LOG_RETENTION_DAYS = "365";
    process.env.EXOMEM_ACCESS_RECORD_HEARTBEAT_MAX_AGE_SECONDS = "180";
    schema = `access_log_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: url.toString() });
    await admin.end();
    pool = new Pool({ connectionString: url.toString() });
    __setExomemSqlForTests(sqlFor(pool));
    __setExomemTransactionForTests(async (work) => {
      const client = await pool.connect();
      await client.query("BEGIN");
      try {
        const result = await work(sqlFor(client));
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
    if (pool) await pool.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
    delete process.env.EXOMEM_CLOUD_ACCESS_LOG_ENABLED;
    delete process.env.EXOMEM_ACCESS_LOG_RETENTION_DAYS;
    delete process.env.EXOMEM_ACCESS_RECORD_HEARTBEAT_MAX_AGE_SECONDS;
  });

  it("fresh recovery after erasure reads only the old cell and cannot become an ordinary session after readmission", async () => {
    const a = await owner("aaaaaaaaaaaaaaaa"),
      b = await owner("bbbbbbbbbbbbbbbb");
    const code = await issueLogRecovery(a.principal, a.cell);
    const receipt = (
      await pool.query(
        "INSERT INTO exomem_cloud_access_receipts(bucket_id,object_key,version_id,provider_at,processed_at) VALUES('bucket','access/events','exact-version',now(),now()) RETURNING id"
      )
    ).rows[0].id;
    const record = (
      await pool.query(
        "INSERT INTO exomem_cloud_access_records(receipt_id,line_number,kind,source_at,provider_at,node,boot_id,event_id,identity_tier,action,target) VALUES($1,0,'kubernetes',now(),now(),'node-a','boot-a','event-a','admin','get','<img src=x onerror=alert(1)>') RETURNING id",
        [receipt]
      )
    ).rows[0].id;
    await pool.query("INSERT INTO exomem_cloud_access_entries(cell_id,record_id) VALUES($1,$2)", [
      a.cell,
      record,
    ]);
    await pool.query(
      "INSERT INTO exomem_cloud_placements(cell_id,pod_uid,node,first_observed_at,last_observed_at,workload_kind,workload_uid) VALUES($1,'pod-old','node-a',now()-interval '1 hour',now()-interval '30 minutes','StatefulSet','workload-a'),($1,'pod-new','node-a',now()-interval '20 minutes',now(),'StatefulSet','workload-a')",
      [a.cell]
    );
    await pool.query(
      "INSERT INTO exomem_cloud_access_records(receipt_id,line_number,kind,source_at,provider_at,node,boot_id,event_id,identity_tier,action) VALUES($1,1,'heartbeat',now()-interval '1 minute',now(),'node-a','boot-a','later-beat','unknown','heartbeat')",
      [receipt]
    );
    await pool.query("UPDATE exomem_cloud_cells SET desired_state='deleted' WHERE cell_id=$1", [
      a.cell,
    ]);
    await pool.query(
      "UPDATE exomem_tenants SET status='deleted',desired_state='deleted',deleted_at=now() WHERE id=$1",
      [a.tenant]
    );
    await pool.query(
      "UPDATE exomem_users SET email=NULL,email_verified_at=NULL,deleted_at=now() WHERE id=$1",
      [a.user]
    );
    const challengeResponse = await handleAccessLogRequest(
      post("/api/exomem/cloud/access-log/challenge", {}),
      "challenge"
    );
    assert.equal(challengeResponse.status, 200);
    const challenge = (await challengeResponse.json()).challenge as string;
    const challengeCookie = challengeResponse.headers.get("set-cookie")!.split(";", 1)[0];
    const recovered = await handleAccessLogRequest(
      post("/api/exomem/cloud/access-log/recover", { code: code.code, challenge }, challengeCookie),
      "recover"
    );
    assert.equal(recovered.status, 200);
    const cookie = recovered.headers.get("set-cookie")!.split(";", 1)[0];
    assert.ok(cookie.startsWith(`${ACCESS_LOG_SESSION_COOKIE.name}=`));
    const crossTenant = new Request(
      `http://app.example.test/api/exomem/cloud/access-log?cellId=${b.cell}`,
      { headers: { cookie } }
    );
    assert.equal((await handleAccessLogRequest(crossTenant, "read")).status, 401);
    const request = new Request("http://app.example.test/api/exomem/cloud/access-log", {
      headers: { cookie },
    });
    const response = await handleAccessLogRequest(request, "read");
    assert.equal(response.status, 200);
    const view = await response.json();
    assert.equal(view.cellId, a.cell);
    assert.equal(view.entries.length, 1);
    assert.equal(view.entries[0].target, "<img src=x onerror=alert(1)>");
    assert.equal(view.coverage, "partial");
    assert.equal(view.placements[0].heartbeat, null);
    assert.equal(view.placements[0].gap, true);
    assert.equal(view.placements[1].gap, false);
    assert.ok(
      new Date(view.placements[1].heartbeat.source_at).getTime() <=
        new Date(view.placements[1].last_observed_at).getTime()
    );
    assert.equal(view.entries[0].reason, null);
    await assert.rejects(resolveCloudOwnerPrincipal(request));
    const raw = cookie.slice(cookie.indexOf("=") + 1);
    assert.equal(await findExomemSessionByDigest(digestSecret(raw)), null);
    await pool.query("UPDATE exomem_users SET email=$2,deleted_at=NULL WHERE id=$1", [
      a.user,
      `${randomUUID()}@example.test`,
    ]);
    await pool.query(
      "UPDATE exomem_tenants SET status='active',desired_state='running',deleted_at=NULL WHERE id=$1",
      [a.tenant]
    );
    await pool.query(
      "INSERT INTO exomem_cloud_cells(cell_id,tenant_id,desired_state) VALUES('cccccccccccccccc',$1,'running')",
      [a.tenant]
    );
    await assert.rejects(resolveCloudOwnerPrincipal(request));
    assert.equal((await (await handleAccessLogRequest(request, "read")).json()).cellId, a.cell);
    await pool.query(
      "UPDATE exomem_cloud_access_grants SET revoked_at=now() WHERE code_digest=$1",
      [digestSecret(code.code)]
    );
    assert.equal((await handleAccessLogRequest(request, "read")).status, 401);
  });

  it("issues an access-log code to the owner's browser session, and refuses an app's token", async () => {
    const who = await issuingOwner();
    process.env.EXOMEM_CLOUD_MCP_URL = RESOURCE;
    process.env.EXOMEM_CLOUD_MCP_PATH = new URL(RESOURCE).pathname;
    const issue = (headers: Record<string, string>, body = JSON.stringify({ cellId: who.cell })) =>
      handleAccessLogRequest(
        new Request("http://app.example.test/api/evermatter/cloud/access-log/recovery", {
          method: "POST",
          headers: { host: "app.example.test", "content-type": "application/json", ...headers },
          body,
        }),
        "issue"
      );
    const codes = async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*) AS n FROM exomem_cloud_access_grants WHERE cell_id=$1",
            [who.cell]
          )
        ).rows[0].n
      );
    try {
      const refused = await issue({ authorization: `Bearer ${who.bearer}` });
      assert.equal(refused.status, 403);
      assert.equal((await refused.json()).error.code, "ACCESS_LOG_BROWSER_REQUIRED");
      const unreadable = await issue({ authorization: `Bearer ${who.bearer}` }, "");
      assert.equal(unreadable.status, 403, "an app is refused before its body is read");
      assert.equal(await codes(), 0);

      const browser = {
        origin: "http://app.example.test",
        cookie: `exomem_session=${who.session}; exomem_csrf=${who.csrf}`,
        "x-exomem-csrf": who.csrf,
      };
      const issued = await issue(browser);
      assert.equal(issued.status, 200);
      const first = (await issued.json()).code;
      assert.equal(typeof first, "string");
      assert.equal(await codes(), 1);

      // A second code ends the first one and the log session it opened, and no code of another person.
      const challenge = await handleAccessLogRequest(
        post("/api/evermatter/cloud/access-log/challenge", {}),
        "challenge"
      );
      const opened = await handleAccessLogRequest(
        post(
          "/api/evermatter/cloud/access-log/recover",
          { code: first, challenge: (await challenge.json()).challenge },
          challenge.headers.get("set-cookie")!.split(";", 1)[0]
        ),
        "recover"
      );
      assert.equal(opened.status, 200);
      const logCookie = opened.headers.get("set-cookie")!.split(";", 1)[0];
      const readWithFirst = (cookie = logCookie) =>
        handleAccessLogRequest(
          new Request("http://app.example.test/api/evermatter/cloud/access-log", {
            headers: { cookie },
          }),
          "read"
        );
      assert.equal((await readWithFirst()).status, 200);
      const other = await issuingOwner();
      const kept = await issueLogRecovery(other.principal, other.cell);
      // The same owner keeps the code for the log of their earlier, deleted server.
      const earlier = { cell: randomCloudCellId(), code: "earlier-server-code" };
      await pool.query(
        "INSERT INTO exomem_cloud_cells(cell_id,tenant_id,desired_state) VALUES($1,$2,'deleted')",
        [earlier.cell, who.tenant]
      );
      await pool.query(
        `INSERT INTO exomem_cloud_access_grants(owner_user_id,tenant_id,cell_id,code_digest,expires_at)
         VALUES($1,$2,$3,$4,now()+interval '1 hour')`,
        [who.user, who.tenant, earlier.cell, digestSecret(earlier.code)]
      );
      const second = await (await issue(browser)).json();
      assert.equal((await readWithFirst()).status, 401);
      const signedIn = await readWithFirst(`${logCookie}; ${browser.cookie}`);
      assert.equal(signedIn.status, 200, "the ended log session does not keep the owner out");
      const live = await pool.query(
        `SELECT code_digest FROM exomem_cloud_access_grants
         WHERE revoked_at IS NULL AND code_digest = ANY($1)`,
        [[first, second.code, kept.code, earlier.code].map((code) => digestSecret(code))]
      );
      assert.deepEqual(
        live.rows.map((row) => row.code_digest.toString("hex")).sort(),
        [second.code, kept.code, earlier.code].map((code) => digestSecret(code).toString("hex")).sort()
      );
      const atOnce = await Promise.all(
        [1, 2, 3].map(() => issueLogRecovery(other.principal, other.cell))
      );
      const left = await pool.query(
        `SELECT code_digest FROM exomem_cloud_access_grants
         WHERE revoked_at IS NULL AND tenant_id = $1`,
        [other.tenant]
      );
      assert.equal(left.rowCount, 1, "of codes made at once one stays");
      assert.ok(
        atOnce.some(({ code }) => digestSecret(code).equals(left.rows[0].code_digest)),
        "and it is one of them"
      );

      // Adding a first factor holds the tenant row before it ends the session; signing out only
      // changes the session.
      const lockTenant = "SELECT id FROM exomem_tenants WHERE id=$1 FOR UPDATE";
      const endSession = (client: PoolClient) =>
        client.query("UPDATE exomem_sessions SET revoked_at=now() WHERE id=$1", [
          who.principal.sessionId,
        ]);
      for (const blockedAt of [
        "exomem:issue-access-log-code-lock",
        "exomem:issue-access-log-code */",
      ]) {
        await pool.query("UPDATE exomem_sessions SET revoked_at=NULL WHERE id=$1", [
          who.principal.sessionId,
        ]);
        const holder = await pool.connect();
        let waiting: ReturnType<typeof issue> | undefined;
        try {
          await holder.query("BEGIN");
          if (blockedAt.endsWith("-lock")) await holder.query(lockTenant, [who.tenant]);
          else await endSession(holder);
          waiting = issue(browser);
          await waitUntilBlocked(blockedAt);
          if (blockedAt.endsWith("-lock")) await endSession(holder);
          await holder.query("COMMIT");
          assert.equal((await waiting).status, 401);
        } finally {
          // Closing the connection frees the waiting request, whatever failed.
          holder.release(true);
          await waiting?.catch(() => undefined);
        }
        assert.equal(await codes(), 1, "an ended session writes no code");
      }
    } finally {
      delete process.env.EXOMEM_CLOUD_MCP_URL;
      delete process.env.EXOMEM_CLOUD_MCP_PATH;
    }
  });

  it("invalid or replayed browser challenges do not exchange a code or create product authority", async () => {
    const a = await owner("dddddddddddddddd");
    const code = await issueLogRecovery(a.principal, a.cell);
    const result = await handleAccessLogRequest(
      post(
        "/api/exomem/cloud/access-log/recover",
        { code: code.code, challenge: "forged" },
        "exomem_access_log_challenge=forged"
      ),
      "recover"
    );
    assert.equal(result.status, 401);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM exomem_cloud_access_sessions session JOIN exomem_cloud_access_grants grant_row ON grant_row.id=session.grant_id WHERE grant_row.owner_user_id=$1",
          [a.user]
        )
      ).rows[0].count,
      0
    );
    const challengeResponse = await handleAccessLogRequest(
      post("/api/exomem/cloud/access-log/challenge", {}),
      "challenge"
    );
    const challenge = (await challengeResponse.json()).challenge as string;
    const cookie = challengeResponse.headers.get("set-cookie")!.split(";", 1)[0];
    const exchange = () =>
      handleAccessLogRequest(
        post("/api/exomem/cloud/access-log/recover", { code: code.code, challenge }, cookie),
        "recover"
      );
    assert.equal((await exchange()).status, 200);
    assert.equal((await exchange()).status, 401);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM exomem_cloud_access_sessions session JOIN exomem_cloud_access_grants grant_row ON grant_row.id=session.grant_id WHERE grant_row.owner_user_id=$1",
          [a.user]
        )
      ).rows[0].count,
      1
    );
    await assert.rejects(issueLogRecovery(a.principal, "bbbbbbbbbbbbbbbb"));
  });

  it("lists what the control plane issued for a cell to that cell's log only, without any grant", async () => {
    const grantKey = signingKey();
    const saved = {
      url: process.env.EXOMEM_CLOUD_MCP_URL,
      path: process.env.EXOMEM_CLOUD_MCP_PATH,
      key: process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY,
    };
    process.env.EXOMEM_CLOUD_MCP_URL = RESOURCE;
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp/v1";
    process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = grantKey;
    try {
      const a = await issuingOwner();
      const b = await issuingOwner();

      // A's export, through the creation route with a grant key.
      const exported = await handleCloudExportsRequest(
        new Request("https://app.example.test/api/exomem/cloud/exports", {
          method: "POST",
          headers: {
            cookie: `exomem_session=${a.session}; exomem_csrf=${a.csrf}`,
            origin: "https://app.example.test",
            host: "app.example.test",
            "x-exomem-csrf": a.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        }),
        {
          env: {
            EXOMEM_CLOUD_MCP_URL: RESOURCE,
            EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
            EXOMEM_CLOUD_EXPORTS_ENABLED: "true",
            EXOMEM_CLOUD_EXPORT_STAGING_ENDPOINT: "https://objects.example.test",
            EXOMEM_CLOUD_GRANT_SIGNING_KEY: grantKey,
          },
        }
      );
      assert.equal(exported.status, 201);
      const exportId = (await exported.json()).export.export_id;

      // A's import grant, through the import path: create, prepare, complete, then a retry.
      const created = await handleCloudImportRequest(
        importRequest(a.bearer, "create", {
          kind: "adopt",
          declared_bytes: 123,
          declared_files: 2,
        }),
        "create"
      );
      assert.equal(created.status, 201);
      const importId = (await created.json()).import.import_id;
      await pool.query(
        "UPDATE exomem_cloud_imports SET recipient='age1test',observed_state='key_ready' WHERE import_id=$1",
        [importId]
      );
      const report = { ciphertext_sha256: "a".repeat(64), ciphertext_bytes: 256 };
      const prepared = await handleCloudImportRequest(
        importRequest(a.bearer, "prepare-upload", report, importId),
        "prepare-upload",
        importId
      );
      assert.equal(prepared.status, 200);
      await pool.query(
        "UPDATE exomem_cloud_imports SET upload_id='multipart-test',part_urls=$2::jsonb,urls_expire_at=now()+interval '1 hour' WHERE import_id=$1",
        [
          importId,
          JSON.stringify([
            { part_number: 1, url: "https://upload.example.test/part", part_size_bytes: 256 },
          ]),
        ]
      );
      const completion = { ...report, part_etags: [{ part_number: 1, etag: '"accepted"' }] };
      for (let attempt = 0; attempt < 2; attempt++) {
        const completed = await handleCloudImportRequest(
          importRequest(a.bearer, "complete", completion, importId),
          "complete",
          importId
        );
        assert.equal(completed.status, 200);
      }

      // A hand-written export, an entry older than the window, and a backfilled entry with no time.
      const rawExportId = randomUUID();
      await pool.query(
        "INSERT INTO exomem_cloud_exports(export_id,cell_id,requested_state) VALUES($1,$2,'superseded')",
        [rawExportId, a.cell]
      );
      await pool.query(
        "INSERT INTO exomem_cloud_issued_entries(cell_id,kind,operation_id,issued_at,signed,write_path) VALUES($1,'export',$2,now()-interval '400 days',true,'unknown')",
        [a.cell, randomUUID()]
      );
      const untimedId = randomUUID();
      await pool.query(
        "INSERT INTO exomem_cloud_issued_entries(cell_id,kind,operation_id,issued_at,signed,write_path) VALUES($1,'import_grant',$2,NULL,true,'unknown')",
        [a.cell, untimedId]
      );

      const beforeDeletion = [
        ["import_grant", untimedId, true, "unknown", true],
        ["export", rawExportId, false, "direct", false],
        ["import_grant", importId, true, "application", false],
        ["export", exportId, true, "application", false],
      ];
      const ownerResponse = await ownerLog(a.session);
      assert.equal(ownerResponse.status, 200);
      const ownerView = await ownerResponse.json();
      assert.equal(ownerView.issuedSource, "control_database");
      assert.deepEqual(issuedRows(ownerView), beforeDeletion);
      assert.equal(ownerView.issuedNext, null);
      assert.deepEqual(Object.keys(ownerView.issued[0]).sort(), [
        "id",
        "issued_at",
        "kind",
        "operation_id",
        "signed",
        "write_path",
      ]);
      const earlier = await (
        await ownerLog(a.session, `?issuedBefore=${ownerView.issued[1].id}`)
      ).json();
      assert.deepEqual(issuedRows(earlier), beforeDeletion.slice(2));
      assert.equal((await ownerLog(a.session, "?issuedBefore=1e3")).status, 400);

      assert.deepEqual((await (await ownerLog(b.session)).json()).issued, []);
      assert.notEqual((await ownerLog(a.session, `?cellId=${b.cell}`)).status, 200);

      // A's cell is deleted, with its grant signed in the deleting transaction.
      const code = await issueLogRecovery(a.principal, a.cell);
      await withExomemTransaction(async (tx) => {
        await tx`UPDATE exomem_cloud_cells SET desired_state='deleted' WHERE cell_id=${a.cell}`;
        await recordCellDeletionGrant(tx, a.cell, {
          env: { EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY: signingKey() },
        });
      });
      await pool.query(
        "UPDATE exomem_tenants SET status='deleted',desired_state='deleted',deleted_at=now() WHERE id=$1",
        [a.tenant]
      );
      const challengeResponse = await handleAccessLogRequest(
        post("/api/exomem/cloud/access-log/challenge", {}),
        "challenge"
      );
      const challenge = (await challengeResponse.json()).challenge as string;
      const challengeCookie = challengeResponse.headers.get("set-cookie")!.split(";", 1)[0];
      const recovered = await handleAccessLogRequest(
        post(
          "/api/exomem/cloud/access-log/recover",
          { code: code.code, challenge },
          challengeCookie
        ),
        "recover"
      );
      assert.equal(recovered.status, 200);
      const cookie = recovered.headers.get("set-cookie")!.split(";", 1)[0];
      const restrictedView = await (
        await handleAccessLogRequest(
          new Request("http://app.example.test/api/exomem/cloud/access-log", {
            headers: { cookie },
          }),
          "read"
        )
      ).json();
      assert.deepEqual(issuedRows(restrictedView), [
        ["deletion", null, true, "application", false],
        ...beforeDeletion,
      ]);
      assert.deepEqual((await (await ownerLog(b.session)).json()).issued, []);

      const grants = (
        await pool.query(
          `SELECT operation_grant AS grant FROM exomem_cloud_exports WHERE export_id=$1
           UNION ALL SELECT operation_grant FROM exomem_cloud_imports WHERE import_id=$2
           UNION ALL SELECT deletion_grant FROM exomem_cloud_cells WHERE cell_id=$3`,
          [exportId, importId, a.cell]
        )
      ).rows.map((row) => row.grant as string | null);
      assert.equal(grants.length, 3);
      for (const grant of grants) {
        assert.ok(grant, "each issuance stored its grant");
        assert.ok(!JSON.stringify(ownerView).includes(grant));
        assert.ok(!JSON.stringify(restrictedView).includes(grant));
      }
    } finally {
      for (const [name, value] of [
        ["EXOMEM_CLOUD_MCP_URL", saved.url],
        ["EXOMEM_CLOUD_MCP_PATH", saved.path],
        ["EXOMEM_CLOUD_GRANT_SIGNING_KEY", saved.key],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("lists an export created with no grant key as an unsigned entry", async () => {
    const owner = await issuingOwner();
    const exported = await handleCloudExportsRequest(
      new Request("https://app.example.test/api/exomem/cloud/exports", {
        method: "POST",
        headers: {
          cookie: `exomem_session=${owner.session}; exomem_csrf=${owner.csrf}`,
          origin: "https://app.example.test",
          host: "app.example.test",
          "x-exomem-csrf": owner.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      {
        env: {
          EXOMEM_CLOUD_MCP_URL: RESOURCE,
          EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
          EXOMEM_CLOUD_EXPORTS_ENABLED: "true",
          EXOMEM_CLOUD_EXPORT_STAGING_ENDPOINT: "https://objects.example.test",
        },
      }
    );
    assert.equal(exported.status, 201);
    const exportId = (await exported.json()).export.export_id;
    assert.equal(
      (
        await pool.query("SELECT operation_grant FROM exomem_cloud_exports WHERE export_id=$1", [
          exportId,
        ])
      ).rows[0].operation_grant,
      null
    );
    assert.deepEqual(issuedRows(await (await ownerLog(owner.session)).json()), [
      ["export", exportId, false, "application", false],
    ]);
  });

  it("backfills issued entries with the times their sources recorded", async () => {
    const root = await mkdtemp(join(tmpdir(), "issued-entries-upgrade-"));
    const upgradeSchema = `issued_upgrade_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    let upgrade: Pool | undefined;
    try {
      for (const file of await readdir("migrations")) {
        if (file.endsWith(".sql") && file < "0120")
          await cp(join("migrations", file), join(root, file));
      }
      await admin.query(`CREATE SCHEMA "${upgradeSchema}"`);
      const url = new URL(databaseUrl!);
      url.searchParams.set("options", `-c search_path=${upgradeSchema},public`);
      await applyMigrations({ databaseUrl: url.toString(), migrationsDir: root });
      upgrade = new Pool({ connectionString: url.toString() });

      const user = (
        await upgrade.query("INSERT INTO exomem_users(email) VALUES($1) RETURNING id", [
          `${randomUUID()}@example.test`,
        ])
      ).rows[0].id;
      const tenant = (
        await upgrade.query(
          "INSERT INTO exomem_tenants(owner_user_id,status,desired_state) VALUES($1,'active','running') RETURNING id",
          [user]
        )
      ).rows[0].id;
      const live = "livelivelivelive";
      await upgrade.query(
        "INSERT INTO exomem_cloud_cells(cell_id,tenant_id,desired_state) VALUES($1,$2,'running')",
        [live, tenant]
      );
      const exportId = randomUUID();
      await upgrade.query(
        "INSERT INTO exomem_cloud_exports(export_id,cell_id,requested_state,created_at) VALUES($1,$2,'superseded','2026-01-02T03:04:05Z')",
        [exportId, live]
      );
      const importId = randomUUID();
      const importGrant = await signCloudOperationGrant(
        {
          operation: "import",
          tenantId: tenant,
          cellId: live,
          operationId: importId,
          ciphertextBytes: 256,
          ciphertextSha256: "a".repeat(64),
        },
        { env: { EXOMEM_CLOUD_GRANT_SIGNING_KEY: signingKey() }, now: Date.UTC(2026, 1, 1) / 1000 }
      );
      await upgrade.query(
        `INSERT INTO exomem_cloud_imports(import_id,cell_id,kind,declared_bytes,declared_files,
           ciphertext_sha256,ciphertext_bytes,part_etags,requested_state,observed_state,operation_grant)
         VALUES($1,$2,'adopt',1,1,$3,256,'[]','uploaded','done',$4)`,
        [importId, live, "a".repeat(64), importGrant]
      );
      const deletionGrant = await signCloudDeletionGrant("signedsignedsign", {
        env: { EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY: signingKey() },
        now: Date.UTC(2026, 2, 1) / 1000,
      });
      for (const [cell, grant] of [
        ["signedsignedsign", deletionGrant],
        ["unsignedunsigned", null],
        ["malformedmalform", "not-a-jwt"],
      ]) {
        await upgrade.query(
          "INSERT INTO exomem_cloud_cells(cell_id,tenant_id,desired_state,deletion_grant) VALUES($1,$2,'deleted',$3)",
          [cell, tenant, grant]
        );
      }

      await cp(
        "migrations/0120_exomem_cloud_issued_entries.sql",
        join(root, "0120_exomem_cloud_issued_entries.sql")
      );
      await applyMigrations({ databaseUrl: url.toString(), migrationsDir: root });

      const { rows } = await upgrade.query(
        "SELECT cell_id,kind,operation_id,issued_at,signed,write_path FROM exomem_cloud_issued_entries ORDER BY id"
      );
      assert.deepEqual(
        rows.map((row) => [
          row.cell_id,
          row.kind,
          row.operation_id,
          row.issued_at === null ? null : row.issued_at.toISOString(),
          row.signed,
          row.write_path,
        ]),
        [
          // A grant that does not decode, or no grant, leaves no time to read.
          ["malformedmalform", "deletion", null, null, true, "unknown"],
          ["unsignedunsigned", "deletion", null, null, false, "unknown"],
          ["livelivelivelive", "export", exportId, "2026-01-02T03:04:05.000Z", false, "unknown"],
          [
            "livelivelivelive",
            "import_grant",
            importId,
            "2026-02-01T00:00:00.000Z",
            true,
            "unknown",
          ],
          ["signedsignedsign", "deletion", null, "2026-03-01T00:00:00.000Z", true, "unknown"],
        ]
      );
    } finally {
      await upgrade?.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
