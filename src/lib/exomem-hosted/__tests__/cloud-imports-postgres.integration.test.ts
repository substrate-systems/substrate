import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { decodeJwt, SignJWT } from "jose";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { handleCloudImportRecipientRequest } from "../../../exomem-gateway/cloud-handler";
import { testUpstream } from "../../../exomem-gateway/__tests__/upstream-fixture";
import { randomCloudCellId } from "../cloud-admission";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { digestSecret, generateExternalToken } from "../security";
import { handleCloudImportRequest } from "../cloud-import-http";
import { resolveApprovedCloudOAuthClient } from "../cloud-oauth";
import { redirectUriApproved } from "../oauth-client-admission";
import { assertCellAcceptsGrant } from "./cell-grant-rules";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const resource = "https://cloud.example.test/mcp/v1";
let pool: Pool;
let schema: string;
let scopedUrl: string;
let savedResource: string | undefined;
let savedPath: string | undefined;

type Owner = {
  userId: string;
  tenantId: string;
  cellId: string;
  token: string;
  cookie: string;
  csrf: string;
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

async function owner(
  tokenResource = resource,
  scopes = ["exomem.read", "exomem.write"]
): Promise<Owner> {
  const user = await pool.query("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `import-${randomUUID()}@example.test`,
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
  const client = await pool.query(
    "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
  );
  const clientId = client.rows[0].id;
  const grant = await pool.query(
    "INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [userId, tenantId, clientId, tokenResource, scopes]
  );
  const family = await pool.query(
    "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day') RETURNING id",
    [grant.rows[0].id, clientId]
  );
  const token = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_oauth_access_tokens (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at) VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour')",
    [digestSecret(token), grant.rows[0].id, family.rows[0].id, clientId, tokenResource, scopes]
  );
  const cookie = generateExternalToken();
  const csrf = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
    [userId, tenantId, digestSecret(cookie), digestSecret(csrf)]
  );
  return { userId, tenantId, cellId, token, cookie, csrf };
}

async function call(
  who: Owner,
  action: "create" | "status" | "prepare-upload" | "complete" | "cancel" | "discard",
  body?: unknown,
  id?: string,
  headers?: Record<string, string>,
  fetchGateway?: typeof fetch
) {
  return handleCloudImportRequest(
    new Request(`https://app.example.test/api/exomem/cloud/imports${id ? `/${id}` : ""}`, {
      method: action === "status" ? "GET" : "POST",
      headers: headers ?? {
        authorization: `Bearer ${who.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    action,
    id,
    fetchGateway
  );
}

async function create(who: Owner) {
  const response = await call(who, "create", {
    kind: "adopt",
    declared_bytes: 123,
    declared_files: 2,
  });
  assert.equal(response.status, 201);
  return (await response.json()).import;
}

/** Records the cell's next storage binding and supersedes the one it holds, as a volume replacement does. */
async function recordBinding(cellId: string): Promise<string> {
  const id = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const held = await client.query(
      "SELECT storage_binding_id FROM exomem_cloud_storage_bindings WHERE cell_id = $1 AND replacement_binding_id IS NULL",
      [cellId]
    );
    const previous: string | null = held.rows[0]?.storage_binding_id ?? null;
    if (previous) {
      await client.query(
        "UPDATE exomem_cloud_storage_bindings SET replacement_binding_id = $2 WHERE storage_binding_id = $1",
        [previous, id]
      );
    }
    await client.query(
      `INSERT INTO exomem_cloud_storage_bindings
         (storage_binding_id, cell_id, previous_binding_id, provider, csi_volume_handle, namespace_uid, claim_uid, volume_uid)
       VALUES ($1, $2, $3, 'hetzner', $4, $5, $6, $7)`,
      [id, cellId, previous, randomUUID(), randomUUID(), randomUUID(), randomUUID()]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return id;
}

async function seedRetiredLegacyImports(cellId: string) {
  await pool.query(
    "UPDATE exomem_cloud_cells SET legacy_imports_fenced_at = now() WHERE cell_id = $1",
    [cellId]
  );
  // The fixture stands in for independent retirement evidence.
  await pool.query(
    "UPDATE exomem_cloud_cells SET legacy_import_retirement_evidence_id = $2 WHERE cell_id = $1",
    [cellId, randomUUID()]
  );
}

async function transport(who: Owner) {
  const row = await create(who);
  await pool.query(
    "UPDATE exomem_cloud_imports SET recipient = 'age1test', observed_state = 'key_ready' WHERE import_id = $1",
    [row.import_id]
  );
  const report = { ciphertext_sha256: "a".repeat(64), ciphertext_bytes: 256 };
  assert.equal((await call(who, "prepare-upload", report, row.import_id)).status, 200);
  const parts = [{ part_number: 1, url: "https://upload.example.test/part", part_size_bytes: 256 }];
  await pool.query(
    "UPDATE exomem_cloud_imports SET upload_id = 'multipart-test', part_urls = $2::jsonb, urls_expire_at = now() + interval '1 hour' WHERE import_id = $1",
    [row.import_id, JSON.stringify(parts)]
  );
  return {
    id: row.import_id as string,
    report,
    completion: { ...report, part_etags: [{ part_number: 1, etag: '"accepted"' }] },
  };
}

describe("Cloud import API PostgreSQL boundary", { skip: !databaseUrl }, () => {
  before(async () => {
    savedResource = process.env.EXOMEM_CLOUD_MCP_URL;
    savedPath = process.env.EXOMEM_CLOUD_MCP_PATH;
    process.env.EXOMEM_CLOUD_MCP_URL = resource;
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp/v1";
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    schema = `cloud_import_it_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.end();
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    scopedUrl = scoped.toString();
    await applyMigrations({ databaseUrl: scopedUrl });
    pool = new Pool({ connectionString: scopedUrl });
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
    if (savedResource === undefined) delete process.env.EXOMEM_CLOUD_MCP_URL;
    else process.env.EXOMEM_CLOUD_MCP_URL = savedResource;
    if (savedPath === undefined) delete process.env.EXOMEM_CLOUD_MCP_PATH;
    else process.env.EXOMEM_CLOUD_MCP_PATH = savedPath;
    await pool?.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it("reports pending, protects another tenant's transport, and rejects caller-selected authority", async () => {
    const alice = await owner();
    const bob = await owner();
    assert.deepEqual(await (await call(alice, "status")).json(), { import: null });
    const pending = await create(alice);
    assert.equal(pending.observed_state, "pending");
    assert.equal(pending.part_urls, null);
    await pool.query(
      'UPDATE exomem_cloud_imports SET recipient = \'age1private\', part_urls = \'[{"part_number":1,"url":"https://upload.example.test/private","part_size_bytes":256}]\' WHERE import_id = $1',
      [pending.import_id]
    );
    for (const action of ["status", "prepare-upload", "complete", "cancel", "discard"] as const) {
      const response = await call(
        bob,
        action,
        action === "prepare-upload"
          ? { ciphertext_sha256: "a".repeat(64), ciphertext_bytes: 256 }
          : action === "complete"
            ? {
                ciphertext_sha256: "a".repeat(64),
                ciphertext_bytes: 256,
                part_etags: [{ part_number: 1, etag: "other" }],
              }
            : undefined,
        pending.import_id
      );
      assert.equal(response.status, 404, action);
      assert.doesNotMatch(await response.text(), /age1private|upload\.example/);
    }
    assert.equal(
      (
        await call(bob, "create", {
          kind: "adopt",
          declared_bytes: 1,
          declared_files: 1,
          cell_id: alice.cellId,
        })
      ).status,
      400
    );
    assert.equal(
      (await call(bob, "create", { kind: "restore", declared_bytes: 1, declared_files: 1 })).status,
      400
    );
    assert.equal((await call(alice, "status", undefined, pending.import_id)).status, 200);
  });

  it("keeps a legacy API reader from releasing a pre-enrolment recipient", async () => {
    const principal = await owner();
    const existing = await create(principal);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient = 'age1legacy', observed_state = 'done' WHERE import_id = $1",
      [existing.import_id]
    );
    const active = await create(principal);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient = 'age1active', observed_state = 'key_ready' WHERE import_id = $1",
      [active.import_id]
    );
    const binding = await recordBinding(principal.cellId);
    const evidence = randomUUID();
    const markRetired = () =>
      pool.query(
        "UPDATE exomem_cloud_cells SET legacy_import_retirement_evidence_id = $2 WHERE cell_id = $1",
        [principal.cellId, evidence]
      );
    const bind = () =>
      pool.query(
        "UPDATE exomem_cloud_cells SET import_storage_binding_id = $2 WHERE cell_id = $1",
        [principal.cellId, binding]
      );
    const clear = async () =>
      (
        await pool.query("SELECT exomem_clear_retired_import_recipients($1) AS cleared", [
          principal.cellId,
        ])
      ).rows[0].cleared;
    await assert.rejects(markRetired(), { code: "23514" });
    await pool.query(
      "UPDATE exomem_cloud_cells SET legacy_imports_fenced_at = now() WHERE cell_id = $1",
      [principal.cellId]
    );
    await assert.rejects(
      pool.query(
        "UPDATE exomem_cloud_imports SET recipient = 'age1replacement' WHERE import_id = $1",
        [existing.import_id]
      ),
      { code: "23514" }
    );
    assert.equal(await clear(), 0);
    await assert.rejects(bind(), { code: "23514" });
    await markRetired();
    assert.equal(await clear(), 1);
    assert.equal(await clear(), 0);
    await assert.rejects(bind(), { code: "23514" });
    const activeReply = await call(principal, "status", undefined, active.import_id);
    assert.equal((await activeReply.json()).import.recipient, "age1active");
    // A row that never published a recipient can still hold an import open.
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient = NULL WHERE import_id = $1",
      [active.import_id]
    );
    await assert.rejects(bind(), { code: "23514" });
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'failed' WHERE import_id = $1",
      [active.import_id]
    );
    await bind();
    const oldReply = await call(principal, "status", undefined, existing.import_id);
    assert.equal(oldReply.status, 200);
    assert.equal((await oldReply.json()).import.recipient, null);
    await assert.rejects(
      pool.query(
        "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files) VALUES ($1, 'adopt', 1, 1)",
        [principal.cellId]
      ),
      { code: "23514" }
    );
  });

  it("keeps a protected import bound to the verified storage epoch", async () => {
    const principal = await owner();
    const binding = await recordBinding(principal.cellId);
    await seedRetiredLegacyImports(principal.cellId);
    await pool.query(
      "UPDATE exomem_cloud_cells SET import_storage_binding_id = $2 WHERE cell_id = $1",
      [principal.cellId, binding]
    );
    const protectedImport = await pool.query(
      "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files, import_storage_binding_id) " +
        "VALUES ($1, 'adopt', 1, 1, $2) RETURNING import_id",
      [principal.cellId, binding]
    );
    const importId = protectedImport.rows[0].import_id;
    await assert.rejects(
      pool.query(
        "UPDATE exomem_cloud_imports SET recipient = 'age1controller' WHERE import_id = $1",
        [importId]
      ),
      { code: "23514" }
    );
    await pool.query(
      "UPDATE exomem_cloud_cells SET import_storage_binding_id = $2 WHERE cell_id = $1",
      [principal.cellId, await recordBinding(principal.cellId)]
    );
    await assert.rejects(
      pool.query(
        "UPDATE exomem_cloud_imports SET upload_id = 'stale-upload' WHERE import_id = $1",
        [importId]
      ),
      { code: "23514" }
    );
    await pool.query(
      "UPDATE exomem_cloud_imports SET requested_state = 'cancelled' WHERE import_id = $1",
      [importId]
    );
    const retry = await pool.query(
      `UPDATE exomem_cloud_imports SET observed_state = 'cleanup_pending',
          part_urls = NULL, urls_expire_at = now() + interval '1 minute'
       WHERE import_id = $1 RETURNING urls_expire_at`,
      [importId]
    );
    assert.ok(retry.rows[0].urls_expire_at instanceof Date);
  });

  it("refuses newly prepared part URLs after cancellation on the same binding", async () => {
    const principal = await owner();
    await seedRetiredLegacyImports(principal.cellId);
    await pool.query(
      "UPDATE exomem_cloud_cells SET import_storage_binding_id = $2 WHERE cell_id = $1",
      [principal.cellId, await recordBinding(principal.cellId)]
    );
    const { import_id: id } = await create(principal);
    assert.equal((await call(principal, "cancel", undefined, id)).status, 200);
    await assert.rejects(
      pool.query(
        `UPDATE exomem_cloud_imports SET upload_id = 'multipart-test', part_urls = $2,
            urls_expire_at = now() + interval '1 minute' WHERE import_id = $1`,
        [
          id,
          JSON.stringify([
            { part_number: 1, url: "https://upload.example.test/1", part_size_bytes: 256 },
          ]),
        ]
      ),
      { code: "23514" }
    );
    const response = await call(principal, "status", undefined, id);
    const { import: cancelled } = await response.json();
    assert.equal(cancelled.requested_state, "cancelled");
    assert.equal(cancelled.part_urls, null);
  });

  it("does not wait on a cell lock while a legacy recipient write holds the import", async () => {
    const current = await owner();
    const unrelated = await owner();
    const row = await create(current);
    const otherRow = await create(unrelated);
    const locked = await pool.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("SELECT 1 FROM exomem_cloud_cells WHERE cell_id = $1 FOR UPDATE", [
        current.cellId,
      ]);
      await assert.rejects(
        pool.query(
          "UPDATE exomem_cloud_imports SET recipient = 'age1pending' WHERE import_id = $1",
          [row.import_id]
        ),
        { code: "55P03" }
      );
      await pool.query(
        "UPDATE exomem_cloud_imports SET recipient = 'age1unrelated' WHERE import_id = $1",
        [otherRow.import_id]
      );
    } finally {
      await locked.query("ROLLBACK");
      locked.release();
    }
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient = 'age1retried' WHERE import_id = $1",
      [row.import_id]
    );
  });

  it("freezes required storage at insertion, including an unpublished requirement", async () => {
    const alice = await owner();
    await assert.rejects(
      pool.query(
        "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files, required_storage_gib) VALUES ($1, 'adopt', 1, 1, 0)",
        [alice.cellId]
      ),
      { code: "23514" }
    );
    const created = await pool.query(
      "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files, required_storage_gib) VALUES ($1, 'adopt', 1, 1, 16) RETURNING import_id",
      [alice.cellId]
    );
    const importId = created.rows[0].import_id;
    for (const requirement of [17, null]) {
      await assert.rejects(
        pool.query(
          "UPDATE exomem_cloud_imports SET required_storage_gib = $2 WHERE import_id = $1",
          [importId, requirement]
        ),
        { code: "23514" }
      );
    }
    await pool.query(
      "UPDATE exomem_cloud_imports SET required_storage_gib = 16, observed_state = 'done' WHERE import_id = $1",
      [importId]
    );
    const legacy = await create(alice);
    await assert.rejects(
      pool.query("UPDATE exomem_cloud_imports SET required_storage_gib = 16 WHERE import_id = $1", [
        legacy.import_id,
      ]),
      { code: "23514" }
    );
    assert.deepEqual(
      (
        await pool.query(
          "SELECT required_storage_gib FROM exomem_cloud_imports WHERE cell_id = $1 ORDER BY required_storage_gib NULLS LAST",
          [alice.cellId]
        )
      ).rows,
      [{ required_storage_gib: 16 }, { required_storage_gib: null }]
    );
  });

  it("records nonnegative staged counts together and never replaces a recorded count", async () => {
    const alice = await owner();
    const created = await create(alice);
    // Each pair violates a distinct column or the both-or-neither constraint.
    for (const [files, bytes] of [
      [1, null],
      [null, 1],
      [-1, 0],
      [0, -1],
    ]) {
      await assert.rejects(
        pool.query(
          "UPDATE exomem_cloud_imports SET staged_files = $2, staged_bytes = $3 WHERE import_id = $1",
          [created.import_id, files, bytes]
        ),
        { code: "23514" }
      );
    }
    await pool.query(
      "UPDATE exomem_cloud_imports SET staged_files = 0, staged_bytes = 0 WHERE import_id = $1",
      [created.import_id]
    );
    // Repeating the same Job report remains harmless.
    await pool.query(
      "UPDATE exomem_cloud_imports SET staged_files = 0, staged_bytes = 0 WHERE import_id = $1",
      [created.import_id]
    );
    for (const [files, bytes] of [
      [1, 0],
      [0, 1],
      [null, null],
    ]) {
      await assert.rejects(
        pool.query(
          "UPDATE exomem_cloud_imports SET staged_files = $2, staged_bytes = $3 WHERE import_id = $1",
          [created.import_id, files, bytes]
        ),
        { code: "23514" }
      );
    }
    assert.deepEqual(
      (
        await pool.query(
          "SELECT staged_files, staged_bytes FROM exomem_cloud_imports WHERE import_id = $1",
          [created.import_id]
        )
      ).rows[0],
      { staged_files: "0", staged_bytes: "0" }
    );
  });

  it("keeps browser CSRF and never borrows valid cookies after bearer failure", async () => {
    const alice = await owner();
    const browser = {
      cookie: `exomem_session=${alice.cookie}; exomem_csrf=${alice.csrf}`,
      origin: "https://app.example.test",
      host: "app.example.test",
      "content-type": "application/json",
    };
    const body = { kind: "adopt", declared_bytes: 1, declared_files: 1 };
    assert.equal((await call(alice, "create", body, undefined, browser)).status, 403);
    assert.equal(
      (
        await call(alice, "create", body, undefined, {
          ...browser,
          "x-exomem-csrf": alice.csrf,
          origin: "https://other.example.test",
        })
      ).status,
      403
    );
    for (const authorization of ["", "Basic bad", "Bearer invalid"]) {
      const denied = await call(alice, "create", body, undefined, {
        ...browser,
        "x-exomem-csrf": alice.csrf,
        authorization,
      });
      assert.equal(denied.status, 401);
      assert.match(
        denied.headers.get("www-authenticate")!,
        /https:\/\/cloud.example.test\/\.well-known\/oauth-protected-resource\/mcp\/v1/
      );
    }
    assert.equal(
      (await call(alice, "create", body, undefined, { ...browser, "x-exomem-csrf": alice.csrf }))
        .status,
      201
    );
  });

  it("rejects wrong-resource, revoked, expired, and insufficient-scope OAuth credentials", async () => {
    const wrongResource = await owner("https://other.example.test/mcp");
    assert.equal((await call(wrongResource, "status")).status, 401);
    const revoked = await owner();
    await pool.query(
      "UPDATE exomem_oauth_access_tokens SET revoked_at = now() WHERE access_digest = $1",
      [digestSecret(revoked.token)]
    );
    assert.equal((await call(revoked, "status")).status, 401);
    const expired = await owner();
    await pool.query(
      "UPDATE exomem_oauth_access_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE access_digest = $1",
      [digestSecret(expired.token)]
    );
    assert.equal((await call(expired, "status")).status, 401);
    for (const scopes of [["exomem.read"], ["exomem.write"]]) {
      assert.equal((await call(await owner(resource, scopes), "status")).status, 403);
    }
  });

  it("serializes create retries and keeps cancellation open until a controller terminal observation", async () => {
    const alice = await owner();
    const importId = randomUUID();
    const body = {
      import_id: importId,
      kind: "archive_members",
      declared_bytes: 2,
      declared_files: 1,
    };
    const retries = await Promise.all([call(alice, "create", body), call(alice, "create", body)]);
    assert.deepEqual(retries.map((response) => response.status).sort(), [200, 201]);
    assert.equal((await call(alice, "create", { ...body, declared_bytes: 3 })).status, 409);
    assert.equal((await call(alice, "cancel", undefined, importId)).status, 200);
    assert.equal((await call(alice, "create", { ...body, import_id: randomUUID() })).status, 409);
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'discarded' WHERE import_id = $1",
      [importId]
    );
    const racing = await Promise.all([
      call(alice, "create", { ...body, import_id: randomUUID() }),
      call(alice, "create", { ...body, import_id: randomUUID() }),
    ]);
    assert.deepEqual(racing.map((response) => response.status).sort(), [201, 409]);
  });

  it("freezes the prepared digest and accepted ETags across concurrent completions and terminal cleanup", async () => {
    const alice = await owner();
    const ready = await transport(alice);
    assert.equal((await call(alice, "prepare-upload", ready.report, ready.id)).status, 200);
    assert.equal(
      (await call(alice, "prepare-upload", { ...ready.report, ciphertext_bytes: 257 }, ready.id))
        .status,
      409
    );
    assert.equal(
      (
        await call(
          alice,
          "complete",
          { ...ready.completion, part_etags: [{ part_number: 2, etag: "wrong" }] },
          ready.id
        )
      ).status,
      409
    );
    const different = {
      ...ready.completion,
      part_etags: [{ part_number: 1, etag: '"replacement"' }],
    };
    const results = await Promise.all([
      call(alice, "complete", ready.completion, ready.id),
      call(alice, "complete", different, ready.id),
    ]);
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
    const accepted = (
      await pool.query("SELECT part_etags FROM exomem_cloud_imports WHERE import_id = $1", [
        ready.id,
      ])
    ).rows[0].part_etags;
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'done', part_urls = NULL WHERE import_id = $1",
      [ready.id]
    );
    const retried = await call(
      alice,
      "complete",
      { ...ready.report, part_etags: accepted },
      ready.id
    );
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).import.observed_state, "done");
    await assert.rejects(
      pool.query("UPDATE exomem_cloud_imports SET ciphertext_bytes = 257 WHERE import_id = $1", [
        ready.id,
      ]),
      /immutable/
    );
    await assert.rejects(
      pool.query("UPDATE exomem_cloud_imports SET part_etags = '[]' WHERE import_id = $1", [
        ready.id,
      ]),
      /immutable/
    );
  });

  async function storedGrant(importId: string): Promise<string | null> {
    const { rows } = await pool.query(
      "SELECT operation_grant FROM exomem_cloud_imports WHERE import_id = $1",
      [importId]
    );
    return rows[0].operation_grant;
  }

  it("waits for the verified serving recipient and binds it into the protected import grant", async (t) => {
    const grantKey = generateKeyPairSync("ed25519");
    const savedKey = process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY;
    const savedControlKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
    process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = grantKey.privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 3).toString("base64url");
    t.after(() => {
      if (savedKey === undefined) delete process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY;
      else process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = savedKey;
      if (savedControlKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      else process.env.EXOMEM_CONTROL_PLANE_KEY = savedControlKey;
    });

    const alice = await owner();
    const binding = await recordBinding(alice.cellId);
    let podUid = randomUUID();
    let registrationId = randomUUID();
    let replyKey = generateKeyPairSync("ed25519");
    const recipient = "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z";
    await seedRetiredLegacyImports(alice.cellId);
    const registerServing = () =>
      pool.query(
        `UPDATE exomem_cloud_cells SET import_storage_binding_id = $2, import_serving_pod_uid = $3,
          import_serving_pod_ip = '192.0.2.30', ready = true, import_serving_registration_id = $4,
          import_serving_reply_key = $5, import_serving_reply_until = now() + interval '1 minute'
       WHERE cell_id = $1`,
        [
          alice.cellId,
          binding,
          podUid,
          registrationId,
          replyKey.publicKey.export({ type: "spki", format: "der" }),
        ]
      );
    await registerServing();
    const { import_id: id } = await create(alice);
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'key_ready' WHERE import_id = $1",
      [id]
    );

    const gatewayConfig = {
      mcpUrl: resource,
      acceptedResources: [resource],
      mcpPath: "/mcp/v1",
      cellTokenKey: Buffer.alloc(32),
      artifactSigningKey: grantKey.privateKey,
    };
    const unreserved = await handleCloudImportRecipientRequest(
      new Request(`https://cloud.example.test/import-recipient?import_id=${id}`, {
        headers: { authorization: `Bearer ${alice.token}` },
      }),
      {
        config: gatewayConfig,
        takeRateLimit: async () => true,
        fetchCell: async () => assert.fail("an unreserved import cannot reach the serving Pod"),
      }
    );
    assert.equal(unreserved.status, 503);

    const pending = await call(
      alice,
      "status",
      undefined,
      id,
      undefined,
      async () => new Response(null, { status: 502 })
    );
    assert.equal(pending.status, 200);
    assert.equal((await pending.json()).import.observed_state, "pending");
    const busy = await call(alice, "status", undefined, id, undefined, async () =>
      assert.fail("another poll holds the reservation")
    );
    assert.equal((await busy.json()).import.recipient, null);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient_lookup_until = now() WHERE import_id = $1",
      [id]
    );

    const obsolete = await call(alice, "status", undefined, id, undefined, async () => {
      const oldPublish = await pool.query(
        "UPDATE exomem_cloud_imports SET verified_recipient = $2 WHERE import_id = $1",
        [id, recipient]
      );
      assert.equal(oldPublish.rowCount, 0);
      return Response.json({
        import_id: id,
        recipient,
        storage_binding_id: randomUUID(),
        registration_id: registrationId,
      });
    });
    assert.equal((await obsolete.json()).import.recipient, null);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient_lookup_until = now() WHERE import_id = $1",
      [id]
    );

    const late = await call(alice, "status", undefined, id, undefined, async () => {
      const blocking = await pool.connect();
      await blocking.query("BEGIN");
      const held = await blocking.query(
        "SELECT recipient_lookup_until FROM exomem_cloud_imports WHERE import_id = $1 FOR UPDATE",
        [id]
      );
      const remaining = held.rows[0].recipient_lookup_until.getTime() - Date.now();
      const release = async () => {
        await blocking.query("ROLLBACK");
        blocking.release();
      };
      setTimeout(() => void release(), remaining + 60);
      await new Promise((resolve) => setTimeout(resolve, remaining - 65));
      return Response.json({
        import_id: id,
        recipient,
        storage_binding_id: binding,
        registration_id: registrationId,
      });
    });
    assert.equal(late.status, 200);
    assert.equal((await late.json()).import.recipient, null);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient_lookup_until = now() WHERE import_id = $1",
      [id]
    );

    const rotated = await call(alice, "status", undefined, id, undefined, async () => {
      const staleRegistration = registrationId;
      podUid = randomUUID();
      registrationId = randomUUID();
      replyKey = generateKeyPairSync("ed25519");
      await registerServing();
      return Response.json({
        import_id: id,
        recipient,
        storage_binding_id: binding,
        registration_id: staleRegistration,
      });
    });
    assert.equal((await rotated.json()).import.recipient, null);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient_lookup_until = now() WHERE import_id = $1",
      [id]
    );

    const browserHeaders = { cookie: `exomem_session=${alice.cookie}; exomem_csrf=${alice.csrf}` };
    const locked = await pool.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("SET LOCAL idle_in_transaction_session_timeout = '2s'");
      await locked.query("LOCK TABLE exomem_oauth_grants IN SHARE MODE");
      // The write lock stays held until the owner request returns.
      const waiting = await call(alice, "status", undefined, id, browserHeaders, async () =>
        assert.fail("a Home grant lock must end the bounded lookup before cell contact")
      );
      assert.equal(waiting.status, 200);
      assert.equal((await waiting.json()).import.recipient, null);
    } finally {
      try {
        await locked.query("ROLLBACK");
      } finally {
        locked.release();
      }
    }
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient_lookup_until = now() WHERE import_id = $1",
      [id]
    );

    const ready = await call(alice, "status", undefined, id, browserHeaders, async (url, init) => {
      assert.equal(String(url), `https://cloud.example.test/import-recipient?import_id=${id}`);
      assert.equal(init?.redirect, "manual");
      const headers = new Headers(init.headers);
      assert.equal(headers.has("cookie"), false);
      assert.match(headers.get("authorization")!, /^Bearer /);
      assert.notEqual(headers.get("authorization"), `Bearer ${alice.token}`);
      return handleCloudImportRecipientRequest(new Request(url, init), {
        config: gatewayConfig,
        takeRateLimit: async () => true,
        upstream: testUpstream(),
        fetchCell: async (target, options) => {
          assert.equal(String(target), `http://192.0.2.30:8765/import-recipient?import_id=${id}`);
          const proof = decodeJwt(new Headers(options?.headers).get("x-exomem-cloud-origin")!);
          const signed_recipient = await new SignJWT({
            import_id: id,
            recipient,
            cell_id: alice.cellId,
            serving_pod_uid: podUid,
            storage_binding_id: binding,
            registration_id: registrationId,
            challenge: proof.jti,
          })
            .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
            .setAudience("exomem-import-recipient-response")
            .setIssuedAt()
            .setExpirationTime("10 seconds")
            .sign(replyKey.privateKey);
          return Response.json({ signed_recipient });
        },
      });
    });
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).import.recipient, recipient);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT recipient, verified_recipient, verified_recipient_registration_id FROM exomem_cloud_imports WHERE import_id = $1",
          [id]
        )
      ).rows[0],
      {
        recipient: null,
        verified_recipient: recipient,
        verified_recipient_registration_id: registrationId,
      }
    );
    await pool.query(
      "UPDATE exomem_cloud_cells SET import_serving_reply_until = now() WHERE cell_id = $1",
      [alice.cellId]
    );
    const report = { ciphertext_sha256: "a".repeat(64), ciphertext_bytes: 256 };
    assert.equal((await call(alice, "prepare-upload", report, id)).status, 200);
    const parts = [
      { part_number: 1, url: "https://upload.example.test/part", part_size_bytes: 256 },
    ];
    await pool.query(
      `UPDATE exomem_cloud_imports SET upload_id = 'multipart-test', part_urls = $2::jsonb,
          urls_expire_at = now() + interval '1 hour' WHERE import_id = $1`,
      [id, JSON.stringify(parts)]
    );
    const completion = { ...report, part_etags: [{ part_number: 1, etag: '"accepted"' }] };
    assert.equal((await call(alice, "complete", completion, id)).status, 200);
    await assertCellAcceptsGrant(await storedGrant(id), grantKey.publicKey, {
      operation: "import",
      tenantId: alice.tenantId,
      cellId: alice.cellId,
      operationId: id,
      objectKey: `cells/${alice.cellId}/imports/${id}.age`,
      ciphertextBytes: report.ciphertext_bytes,
      ciphertextSha256: report.ciphertext_sha256,
      recipient,
    });
    await pool.query(
      `UPDATE exomem_cloud_cells SET import_storage_binding_id = $2, import_serving_pod_uid = $3,
          import_serving_registration_id = NULL, import_serving_reply_key = NULL, import_serving_reply_until = NULL
          WHERE cell_id = $1`,
      [alice.cellId, await recordBinding(alice.cellId), randomUUID()]
    );
    const changed = await call(alice, "status", undefined, id);
    const { import: stale } = await changed.json();
    assert.equal(stale.recipient, null);
    assert.equal(stale.part_urls, null);
    assert.equal(stale.error_code, "IMPORT_STORAGE_CHANGED");
    assert.equal((await call(alice, "complete", completion, id)).status, 409);
  });

  it("signs the import grant when the upload completes, binding the declared ciphertext", async () => {
    const grantKey = generateKeyPairSync("ed25519");
    const savedKey = process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY;
    process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = grantKey.privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();
    try {
      const alice = await owner();
      // transport() creates the import and prepares the upload: nothing is complete, so nothing is signed.
      const ready = await transport(alice);
      assert.equal(await storedGrant(ready.id), null);

      const completed = await call(alice, "complete", ready.completion, ready.id);
      assert.equal(completed.status, 200);
      const grant = await storedGrant(ready.id);
      await assertCellAcceptsGrant(grant, grantKey.publicKey, {
        operation: "import",
        tenantId: alice.tenantId,
        cellId: alice.cellId,
        operationId: ready.id,
        objectKey: `cells/${alice.cellId}/imports/${ready.id}.age`,
        ciphertextBytes: ready.report.ciphertext_bytes,
        ciphertextSha256: ready.report.ciphertext_sha256,
      });
      // The status answer is the owner's; the grant is for the cell's Job.
      assert.doesNotMatch(await completed.text(), /operation_grant/);
      assert.doesNotMatch(
        JSON.stringify((await (await call(alice, "status")).json()).import),
        /operation_grant/
      );

      // A retried completion is answered from the row and signs nothing new.
      assert.equal((await call(alice, "complete", ready.completion, ready.id)).status, 200);
      assert.equal(await storedGrant(ready.id), grant);
    } finally {
      if (savedKey === undefined) delete process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY;
      else process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = savedKey;
    }
  });

  it("completes an import with a NULL grant while no grant key is configured", async () => {
    const savedKey = process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY;
    delete process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY;
    try {
      const alice = await owner();
      const ready = await transport(alice);
      assert.equal((await call(alice, "complete", ready.completion, ready.id)).status, 200);
      assert.equal(await storedGrant(ready.id), null);
      const { rows } = await pool.query(
        "SELECT requested_state FROM exomem_cloud_imports WHERE import_id = $1",
        [ready.id]
      );
      assert.equal(rows[0].requested_state, "uploaded");
    } finally {
      if (savedKey !== undefined) process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = savedKey;
    }
  });

  it("refuses unready and expired transport and malformed metadata before accepting completion", async () => {
    const alice = await owner();
    const row = await create(alice);
    const report = { ciphertext_sha256: "a".repeat(64), ciphertext_bytes: 256 };
    assert.equal((await call(alice, "prepare-upload", report, row.import_id)).status, 409);
    await pool.query(
      "UPDATE exomem_cloud_imports SET recipient = 'age1test', observed_state = 'key_ready' WHERE import_id = $1",
      [row.import_id]
    );
    for (const bad of [
      { ...report, ciphertext_bytes: -1 },
      { ...report, ciphertext_bytes: 0 },
      { ...report, ciphertext_sha256: "bad" },
      { ...report, member_names: ["private"] },
    ]) {
      assert.equal((await call(alice, "prepare-upload", bad, row.import_id)).status, 400);
    }
    assert.equal((await call(alice, "prepare-upload", report, row.import_id)).status, 200);
    const completion = { ...report, part_etags: [{ part_number: 1, etag: "ok" }] };
    assert.equal((await call(alice, "complete", completion, row.import_id)).status, 409);
    await pool.query(
      'UPDATE exomem_cloud_imports SET upload_id = \'expired\', part_urls = \'[{"part_number":1,"url":"https://upload.example.test/expired","part_size_bytes":256}]\', urls_expire_at = now() - interval \'1 second\' WHERE import_id = $1',
      [row.import_id]
    );
    assert.equal((await call(alice, "complete", completion, row.import_id)).status, 409);
    assert.equal(
      (
        await call(
          alice,
          "complete",
          { ...completion, part_etags: [...completion.part_etags, ...completion.part_etags] },
          row.import_id
        )
      ).status,
      400
    );
  });

  it("permits status, cancel, and discard during suspension while refusing write starts and completion", async () => {
    const alice = await owner();
    const ready = await transport(alice);
    await pool.query("UPDATE exomem_cloud_cells SET desired_state = 'stopped' WHERE cell_id = $1", [
      alice.cellId,
    ]);
    await pool.query(
      "UPDATE exomem_tenants SET status = 'suspended', desired_state = 'suspended' WHERE id = $1",
      [alice.tenantId]
    );
    assert.equal((await call(alice, "status", undefined, ready.id)).status, 200);
    assert.equal(
      (await call(alice, "create", { kind: "adopt", declared_bytes: 1, declared_files: 1 })).status,
      403
    );
    assert.equal((await call(alice, "prepare-upload", ready.report, ready.id)).status, 403);
    assert.equal((await call(alice, "complete", ready.completion, ready.id)).status, 403);
    const cancelled = await call(alice, "cancel", undefined, ready.id);
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).import.observed_state, "key_ready");
    const discarded = await call(alice, "discard", undefined, ready.id);
    assert.equal(discarded.status, 200);
    assert.equal((await discarded.json()).import.requested_state, "discard_requested");
  });

  it("reserves the cell for an older discard and reports deferred cleanup without claiming completion", async () => {
    const alice = await owner();
    const older = await create(alice);
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'done' WHERE import_id = $1",
      [older.import_id]
    );
    const newer = await create(alice);
    assert.equal((await call(alice, "discard", undefined, older.import_id)).status, 409);
    assert.equal(
      (await (await call(alice, "status", undefined, older.import_id)).json()).import
        .requested_state,
      "requested"
    );
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'discarded' WHERE import_id = $1",
      [newer.import_id]
    );
    assert.equal((await call(alice, "discard", undefined, older.import_id)).status, 200);
    assert.equal(
      (await call(alice, "create", { kind: "adopt", declared_bytes: 1, declared_files: 1 })).status,
      409
    );
    assert.equal((await (await call(alice, "status")).json()).import.import_id, older.import_id);
    for (const observation of [
      "cleanup_running",
      "cleanup_stopping",
      "cleanup_discard_stopping",
      "cleanup_pending",
    ]) {
      await pool.query("UPDATE exomem_cloud_imports SET observed_state = $2 WHERE import_id = $1", [
        older.import_id,
        observation,
      ]);
      const pending = await (await call(alice, "status", undefined, older.import_id)).json();
      assert.equal(pending.import.observed_state, observation);
      assert.equal(pending.import.error_code, null);
      assert.equal(
        (await call(alice, "create", { kind: "adopt", declared_bytes: 1, declared_files: 1 }))
          .status,
        409
      );
    }
    await pool.query(
      "UPDATE exomem_cloud_imports SET observed_state = 'discarded' WHERE import_id = $1",
      [older.import_id]
    );
    assert.equal(
      (await call(alice, "create", { kind: "adopt", declared_bytes: 1, declared_files: 1 })).status,
      201
    );
  });

  it("admits loopback CLI redirects without marketplace identity and preserves disabled admission on replay", async () => {
    const client = await resolveApprovedCloudOAuthClient("exomem-cloud-cli");
    assert.ok(client);
    assert.equal(redirectUriApproved(client.redirectUris, "http://127.0.0.1:49152/callback"), true);
    const row = (
      await pool.query(
        "SELECT client_platform, oauth_client_config_sha256 FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
      )
    ).rows[0];
    assert.deepEqual(row, { client_platform: null, oauth_client_config_sha256: null });
    await pool.query(
      "UPDATE exomem_oauth_clients SET enabled = false WHERE client_id = 'exomem-cloud-cli'"
    );
    await applyMigrations({ databaseUrl: scopedUrl });
    assert.equal(await resolveApprovedCloudOAuthClient("exomem-cloud-cli"), null);
  });
  it("upgrades C5 cleanup authority without re-enabling an operator-disabled CLI client", async () => {
    const migrationRoot = await mkdtemp(join(tmpdir(), "cloud-import-upgrade-"));
    const upgradeSchema = `cloud_import_upgrade_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    let upgrade: Pool | undefined;
    try {
      for (const file of await readdir("migrations")) {
        if (file.endsWith(".sql") && file < "0060")
          await cp(join("migrations", file), join(migrationRoot, file));
      }
      await admin.query(`CREATE SCHEMA "${upgradeSchema}"`);
      const url = new URL(databaseUrl!);
      url.searchParams.set("options", `-c search_path=${upgradeSchema},public`);
      await applyMigrations({ databaseUrl: url.toString(), migrationsDir: migrationRoot });
      upgrade = new Pool({ connectionString: url.toString() });
      assert.equal(
        (await upgrade.query("SELECT to_regclass('exomem_cloud_imports') AS table_name")).rows[0]
          .table_name,
        null
      );
      await upgrade.query(`INSERT INTO exomem_oauth_clients (client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest)
        VALUES ('exomem-cloud-cli', 'pinned', false, '["http://127.0.0.1/callback"]',
          digest(convert_to('["http://127.0.0.1/callback"]'::jsonb::text, 'utf8'), 'sha256'))`);
      await cp(
        "migrations/0060_exomem_cloud_imports.sql",
        join(migrationRoot, "0060_exomem_cloud_imports.sql")
      );
      await applyMigrations({ databaseUrl: url.toString(), migrationsDir: migrationRoot });
      const cellId = randomCloudCellId();
      const created = await upgrade.query(
        `WITH owner AS (
        INSERT INTO users (email) VALUES ($1) RETURNING id
      ), tenant AS (
        INSERT INTO exomem_tenants (owner_user_id) SELECT id FROM owner RETURNING id
      ), cell AS (
        INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state)
        SELECT $2, id, 'running' FROM tenant RETURNING cell_id
      ) INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files)
        SELECT cell_id, 'adopt', 1, 1 FROM cell RETURNING import_id`,
        [`upgrade-${randomUUID()}@example.test`, cellId]
      );
      const importId = created.rows[0].import_id;
      await assert.rejects(
        upgrade.query(
          "UPDATE exomem_cloud_imports SET observed_state = 'cleanup_pending' WHERE import_id = $1",
          [importId]
        ),
        { code: "23514" }
      );
      await applyMigrations({ databaseUrl: url.toString() });
      for (const observation of [
        "cleanup_running",
        "cleanup_stopping",
        "cleanup_discard_stopping",
        "cleanup_pending",
      ]) {
        await upgrade.query(
          "UPDATE exomem_cloud_imports SET observed_state = $2 WHERE import_id = $1",
          [importId, observation]
        );
        await assert.rejects(
          upgrade.query(
            "INSERT INTO exomem_cloud_imports (cell_id, kind, declared_bytes, declared_files) VALUES ($1, 'adopt', 1, 1)",
            [cellId]
          ),
          { code: "23505" }
        );
      }
      assert.equal(
        (
          await upgrade.query(
            "SELECT enabled FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
          )
        ).rows[0].enabled,
        false
      );
      assert.equal(
        (await upgrade.query("SELECT count(*)::int AS count FROM exomem_cloud_imports")).rows[0]
          .count,
        1
      );
    } finally {
      await upgrade?.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`);
      await admin.end();
      await rm(migrationRoot, { recursive: true, force: true });
    }
  });
});
