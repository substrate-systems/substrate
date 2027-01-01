import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { randomCloudCellId } from "../cloud-admission";
import {
  assertGrantOwnsCloudCell,
  assertPrincipalOwnsCloudCell,
  CloudPrincipalHasNoCellError,
  cloudUploadLoginEnded,
  findCloudOAuthAccessToken,
  findCloudOAuthLogin,
  resolveApprovedCloudOAuthClient,
} from "../cloud-oauth";
import { __setExomemSqlForTests, type ExomemSql } from "../db";
import { oauthClientContext, oauthClientDisplayName } from "../oauth-client-identity";
import { recordLegacyTokenUse } from "../oauth-path-use";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Task 3.5: Cloud OAuth client admission and exact-resource token binding
// (design D2) against real PostgreSQL.

const CLOUD_RESOURCE = "https://cloud.example.test/mcp/v1";
const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
let pool: Pool | undefined;
let schema: string | undefined;

function taggedSql(client: Pool): ExomemSql {
  return async (strings, ...values) => {
    let text = strings[0];
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await client.query(text, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount ?? 0 };
  };
}

async function admitCimdHost(platform: "claude" | "openai", host: string): Promise<void> {
  await pool!.query(
    "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [platform, host]
  );
}

async function createCimdClient(input: {
  clientId: string;
  host: string;
  enabled?: boolean;
  freshMetadata?: boolean;
}): Promise<void> {
  const redirectUris = [`https://${input.host}/callback`];
  await pool!.query(
    `INSERT INTO exomem_oauth_clients (
       client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
       metadata_document_digest, metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at,
       cimd_host, client_platform, oauth_client_config_sha256
     ) VALUES (
       $1, 'cimd', $2, $3::jsonb, digest(convert_to($3::jsonb::text, 'utf8'), 'sha256'),
       $4, now(), 3600, $5, $6, 'claude', $7
     )`,
    [
      input.clientId,
      input.enabled ?? true,
      JSON.stringify(redirectUris),
      randomBytes(32),
      input.freshMetadata === false ? new Date(Date.now() - 1000) : new Date(Date.now() + 3600_000),
      input.host,
      randomBytes(32).toString("hex"),
    ]
  );
}

async function newTenantWithCell(desiredState: string | null): Promise<string> {
  const email = `cloud-oauth-${randomUUID()}@example.test`;
  const user = await pool!.query<{ id: string }>("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    email,
  ]);
  const tenant = await pool!.query<{ id: string }>(
    "INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id",
    [user.rows[0]!.id]
  );
  const tenantId = tenant.rows[0]!.id;
  if (desiredState) {
    const cellId = randomCloudCellId();
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, $3)",
      [cellId, tenantId, desiredState]
    );
  }
  return tenantId;
}

async function mintAccessToken(input: {
  clientDbId: string;
  tenantId: string;
  userId: string;
  resource: string;
}): Promise<Buffer> {
  const grant = await pool!.query<{ id: string }>(
    `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
     VALUES ($1, $2, $3, $4, '{}')
     RETURNING id`,
    [input.userId, input.tenantId, input.clientDbId, input.resource]
  );
  const family = await pool!.query<{ id: string }>(
    `INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at)
     VALUES ($1, $2, now() + interval '1 day')
     RETURNING id`,
    [grant.rows[0]!.id, input.clientDbId]
  );
  const accessDigest = randomBytes(32);
  await pool!.query(
    `INSERT INTO exomem_oauth_access_tokens (
       access_digest, grant_id, family_id, client_id, resource, scopes, expires_at
     ) VALUES ($1, $2, $3, $4, $5, '{}', now() + interval '1 hour')`,
    [accessDigest, grant.rows[0]!.id, family.rows[0]!.id, input.clientDbId, input.resource]
  );
  return accessDigest;
}

describe("Exomem Cloud OAuth admission PostgreSQL integration", { skip: !databaseUrl }, () => {
  before(async () => {
    schema = `cloud_oauth_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString() });
    __setExomemSqlForTests(taggedSql(pool));
  });

  after(async () => {
    __setExomemSqlForTests(null);
    if (pool) await pool.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it("admits a CIMD client on an empty cohort once its host is approved", async () => {
    const clientId = `https://approved-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });

    const approved = await resolveApprovedCloudOAuthClient(clientId);
    assert.ok(approved);
    assert.equal(approved!.clientId, clientId);
    assert.equal(approved!.admissionMode, "cimd");
  });

  it("refuses a client whose host is not on the admitted list", async () => {
    const clientId = `https://unapproved-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    // Deliberately not admitting this host.
    await createCimdClient({ clientId, host });
    assert.equal(await resolveApprovedCloudOAuthClient(clientId), null);
  });

  it("refuses a disabled client and one with stale metadata, even on an admitted host", async () => {
    const disabledClientId = `https://disabled-${randomUUID()}.example.test/client.json`;
    const disabledHost = new URL(disabledClientId).hostname;
    await admitCimdHost("claude", disabledHost);
    await createCimdClient({ clientId: disabledClientId, host: disabledHost, enabled: false });
    assert.equal(await resolveApprovedCloudOAuthClient(disabledClientId), null);

    const staleClientId = `https://stale-${randomUUID()}.example.test/client.json`;
    const staleHost = new URL(staleClientId).hostname;
    await admitCimdHost("claude", staleHost);
    await createCimdClient({ clientId: staleClientId, host: staleHost, freshMetadata: false });
    assert.equal(await resolveApprovedCloudOAuthClient(staleClientId), null);
  });

  it("refuses a token minted for another resource, such as a retired Hosted token", async () => {
    const clientId = `https://cross-resource-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });
    const clientRow = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
      [clientId]
    );
    const clientDbId = clientRow.rows[0]!.id;
    const tenantId = await newTenantWithCell("running");
    const tenant = await pool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const userId = tenant.rows[0]!.owner_user_id;

    // Retired Hosted tokens stay in the table until they expire; the Cloud
    // path must never accept one.
    const hostedToken = await mintAccessToken({
      clientDbId,
      tenantId,
      userId,
      resource: "https://substratesystems.io/api/exomem/mcp/v1",
    });
    assert.equal(await findCloudOAuthAccessToken(hostedToken, [CLOUD_RESOURCE]), null);

    const cloudToken = await mintAccessToken({
      clientDbId,
      tenantId,
      userId,
      resource: CLOUD_RESOURCE,
    });
    const found = await findCloudOAuthAccessToken(cloudToken, [CLOUD_RESOURCE]);
    assert.equal(found?.resource, CLOUD_RESOURCE);

    // move-cloud-to-evermatter-hosts: a token issued for the old host stays valid once the
    // accepted list leads with the new host, and stops only when the old host leaves the list.
    const NEW_HOST_RESOURCE = "https://mcp.example.test/mcp/v1";
    const moved = await findCloudOAuthAccessToken(cloudToken, [NEW_HOST_RESOURCE, CLOUD_RESOURCE]);
    assert.equal(moved?.resource, CLOUD_RESOURCE);
    assert.equal(await findCloudOAuthAccessToken(cloudToken, [NEW_HOST_RESOURCE]), null);
  });

  it("L3: refuses a Cloud token once the tenant is deletion_pending or deleted, even with a live cell", async () => {
    const clientId = `https://deletion-status-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });
    const clientRow = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
      [clientId]
    );
    const clientDbId = clientRow.rows[0]!.id;
    const tenantId = await newTenantWithCell("running");
    const tenant = await pool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const accessDigest = await mintAccessToken({
      clientDbId,
      tenantId,
      userId: tenant.rows[0]!.owner_user_id,
      resource: CLOUD_RESOURCE,
    });
    assert.ok(
      await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]),
      "sanity: the token is live before the tenant's status changes"
    );

    await pool!.query("UPDATE exomem_tenants SET status = 'deletion_pending' WHERE id = $1", [
      tenantId,
    ]);
    assert.equal(
      await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]),
      null,
      "deletion_pending refuses the token even though the cell row is still 'running'"
    );

    await pool!.query(
      "UPDATE exomem_tenants SET status = 'deleted', deleted_at = now() WHERE id = $1",
      [tenantId]
    );
    assert.equal(await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]), null);
  });

  it("finds a Cloud token's cell and desired_state without gating on it", async () => {
    const clientId = `https://routing-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });
    const clientRow = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
      [clientId]
    );
    const clientDbId = clientRow.rows[0]!.id;
    const tenantId = await newTenantWithCell("stopped");
    const tenant = await pool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const accessDigest = await mintAccessToken({
      clientDbId,
      tenantId,
      userId: tenant.rows[0]!.owner_user_id,
      resource: CLOUD_RESOURCE,
    });
    const found = await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]);
    assert.ok(found);
    assert.equal(found!.cellDesiredState, "stopped");
  });

  // The gateway names a token's client to the cell from these stored facts; a
  // context taken from anything else would give a chat app a coding level.
  it("returns each token's stored client, from which a loopback client is coding and a web client conversation", async () => {
    const tenantId = await newTenantWithCell("running");
    const owner = await pool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const cli = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
    );
    const generic = await pool!.query<{ id: string }>(
      `INSERT INTO exomem_oauth_clients (
         client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name
       ) VALUES (
         $1, 'generic', true, $2::jsonb, digest(convert_to($2::jsonb::text, 'utf8'), 'sha256'),
         'Example Agent'
       ) RETURNING id`,
      [randomUUID(), JSON.stringify(["https://agent.example.test/callback"])]
    );
    await pool!.query("UPDATE exomem_oauth_generic_client_lane SET enabled = true");
    try {
      const lookup = async (clientDbId: string) => {
        const found = await findCloudOAuthAccessToken(
          await mintAccessToken({
            clientDbId,
            tenantId,
            userId: owner.rows[0]!.owner_user_id,
            resource: CLOUD_RESOURCE,
          }),
          [CLOUD_RESOURCE]
        );
        assert.ok(found);
        return found.client;
      };
      const pinnedLoopback = await lookup(cli.rows[0]!.id);
      assert.equal(pinnedLoopback.admissionMode, "pinned");
      assert.equal(oauthClientContext(pinnedLoopback.redirectUris), "coding");
      const genericWeb = await lookup(generic.rows[0]!.id);
      assert.equal(oauthClientContext(genericWeb.redirectUris), "conversation");
      assert.equal(
        oauthClientDisplayName(genericWeb, genericWeb.redirectUris[0]!).displayName,
        "Example Agent"
      );
    } finally {
      await pool!.query("UPDATE exomem_oauth_generic_client_lane SET enabled = false");
    }
  });

  it("refuses a token whose tenant's only cell row is deleted", async () => {
    const clientId = `https://deleted-cell-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });
    const clientRow = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
      [clientId]
    );
    const clientDbId = clientRow.rows[0]!.id;
    const tenantId = await newTenantWithCell("deleted");
    const tenant = await pool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const accessDigest = await mintAccessToken({
      clientDbId,
      tenantId,
      userId: tenant.rows[0]!.owner_user_id,
      resource: CLOUD_RESOURCE,
    });
    assert.equal(await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]), null);
  });

  it("issues Cloud tokens only to a principal owning a non-deleted cell row", async () => {
    const withCell = await newTenantWithCell("running");
    await assertPrincipalOwnsCloudCell(withCell);

    const withoutCell = await newTenantWithCell(null);
    await assert.rejects(assertPrincipalOwnsCloudCell(withoutCell), CloudPrincipalHasNoCellError);

    const deletedOnly = await newTenantWithCell("deleted");
    await assert.rejects(assertPrincipalOwnsCloudCell(deletedOnly), CloudPrincipalHasNoCellError);
  });

  // Security review finding 7: the hosted-shared minting queries
  // (issueOAuthTokensFromCodeAtomic, rotateOAuthRefreshTokenAtomic) know
  // nothing about Cloud cells -- this is the post-condition the token route
  // applies to their result, keyed on the grant id they already return.
  it("refuses grant-keyed Cloud token issuance for a tenant without a live cell row", async () => {
    const clientId = `https://grant-owns-cell-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });
    const clientRow = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
      [clientId]
    );
    const clientDbId = clientRow.rows[0]!.id;

    async function grantFor(tenantId: string): Promise<string> {
      const tenant = await pool!.query<{ owner_user_id: string }>(
        "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
        [tenantId]
      );
      const grant = await pool!.query<{ id: string }>(
        `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
         VALUES ($1, $2, $3, $4, '{exomem.read,exomem.write}')
         RETURNING id`,
        [tenant.rows[0]!.owner_user_id, tenantId, clientDbId, CLOUD_RESOURCE]
      );
      return grant.rows[0]!.id;
    }

    const withCell = await grantFor(await newTenantWithCell("running"));
    await assertGrantOwnsCloudCell(withCell);

    const withoutCell = await grantFor(await newTenantWithCell(null));
    await assert.rejects(assertGrantOwnsCloudCell(withoutCell), CloudPrincipalHasNoCellError);

    const deletedOnly = await grantFor(await newTenantWithCell("deleted"));
    await assert.rejects(assertGrantOwnsCloudCell(deletedOnly), CloudPrincipalHasNoCellError);
  });

  // bridge-cloud-agent-uploads: a delegated upload holds no bearer and may
  // outlive one 15-minute access token, so its login family is what counts.
  it("follows a delegated upload's login family through each revocation, not its access token", async () => {
    const clientId = `https://upload-login-${randomUUID()}.example.test/client.json`;
    const host = new URL(clientId).hostname;
    await admitCimdHost("claude", host);
    await createCimdClient({ clientId, host });
    const clientRow = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
      [clientId]
    );
    const tenantId = await newTenantWithCell("running");
    const tenant = await pool!.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM exomem_tenants WHERE id = $1",
      [tenantId]
    );
    const userId = tenant.rows[0]!.owner_user_id;
    const accessDigest = await mintAccessToken({
      clientDbId: clientRow.rows[0]!.id,
      tenantId,
      userId,
      resource: CLOUD_RESOURCE,
    });
    const token = await pool!.query<{ family_id: string; grant_id: string }>(
      "SELECT family_id, grant_id FROM exomem_oauth_access_tokens WHERE access_digest = $1",
      [accessDigest]
    );
    const login = { familyId: token.rows[0]!.family_id, grantId: token.rows[0]!.grant_id };
    const current = () => findCloudOAuthLogin(login, [CLOUD_RESOURCE]);
    const ended = () => cloudUploadLoginEnded({ ...login, resource: CLOUD_RESOURCE });

    await pool!.query(
      // A 15-minute token issued 20 minutes ago, as an upload long after the handoff would see.
      `UPDATE exomem_oauth_access_tokens
       SET created_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes'
       WHERE access_digest = $1`,
      [accessDigest]
    );
    assert.equal(await findCloudOAuthAccessToken(accessDigest, [CLOUD_RESOURCE]), null);
    const found = await current();
    assert.equal(found?.tenantId, tenantId);
    assert.equal(found?.clientId, clientId);
    assert.equal(found?.cellDesiredState, "running");
    assert.equal("scopes" in found!, false);
    assert.equal(await ended(), false, "an expired access token does not end its login");

    assert.equal(
      await findCloudOAuthLogin({ ...login, grantId: randomUUID() }, [CLOUD_RESOURCE]),
      null
    );
    assert.equal(await findCloudOAuthLogin(login, ["https://hosted.example.test/mcp"]), null);

    const revocations: Array<[string, string, string, boolean]> = [
      [
        "UPDATE exomem_oauth_token_families SET revoked_at = now() WHERE id = $1",
        "UPDATE exomem_oauth_token_families SET revoked_at = NULL WHERE id = $1",
        login.familyId,
        true,
      ],
      [
        "UPDATE exomem_oauth_grants SET revoked_at = now() WHERE id = $1",
        "UPDATE exomem_oauth_grants SET revoked_at = NULL WHERE id = $1",
        login.grantId,
        true,
      ],
      [
        `INSERT INTO exomem_oauth_account_blocks (owner_user_id, tenant_id, blocked_reason)
         SELECT owner_user_id, id, 'operator_revoked' FROM exomem_tenants WHERE id = $1`,
        "DELETE FROM exomem_oauth_account_blocks WHERE tenant_id = $1",
        tenantId,
        false,
      ],
      [
        "UPDATE exomem_tenants SET status = 'deletion_pending' WHERE id = $1",
        "UPDATE exomem_tenants SET status = 'provisioning' WHERE id = $1",
        tenantId,
        false,
      ],
      [
        "UPDATE exomem_oauth_clients SET enabled = false WHERE client_id = $1",
        "UPDATE exomem_oauth_clients SET enabled = true WHERE client_id = $1",
        clientId,
        false,
      ],
    ];
    for (const [revoke, restore, id, permanent] of revocations) {
      await pool!.query(revoke, [id]);
      assert.equal(await current(), null, revoke);
      assert.equal(await ended(), permanent, revoke);
      await pool!.query(restore, [id]);
      assert.equal((await current())?.familyId, login.familyId, restore);
    }
    await pool!.query(
      `UPDATE exomem_oauth_token_families
       SET created_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes'
       WHERE id = $1`,
      [login.familyId]
    );
    assert.equal(await ended(), true, "an expired family ends its login");
    assert.equal(await cloudUploadLoginEnded({ ...login, grantId: randomUUID(), resource: CLOUD_RESOURCE }), false);
  });

  // The legacy path retires on this record (migration 0113): a legacy token call that goes
  // unrecorded could retire the path under a live connection, and a record that moved on every
  // call would write on each refresh.
  it("records the legacy token endpoint's last use at most once an hour, and no Evermatter use", async () => {
    const call = (path: string) =>
      new Request(`https://evermatter.example.test${path}/token`, {
        method: "POST",
        headers: { host: "evermatter.example.test" },
      });
    const rows = async () =>
      (
        await pool!.query<{ app_origin: string; last_seen_at: Date }>(
          "SELECT app_origin, last_seen_at FROM exomem_oauth_legacy_token_use"
        )
      ).rows;

    await recordLegacyTokenUse(call("/api/evermatter/oauth"));
    assert.deepEqual(await rows(), []);

    await recordLegacyTokenUse(call("/api/exomem/oauth"));
    const [first] = await rows();
    assert.ok(first?.app_origin);

    await recordLegacyTokenUse(call("/api/exomem/oauth"));
    assert.deepEqual(await rows(), [first]);

    await pool!.query(
      "UPDATE exomem_oauth_legacy_token_use SET last_seen_at = last_seen_at - interval '2 hours'"
    );
    const [shifted] = await rows();
    await recordLegacyTokenUse(call("/api/exomem/oauth"));
    const later = await rows();
    assert.equal(later.length, 1);
    assert.ok(later[0]!.last_seen_at.getTime() - shifted!.last_seen_at.getTime() > 3_600_000);
  });
});
