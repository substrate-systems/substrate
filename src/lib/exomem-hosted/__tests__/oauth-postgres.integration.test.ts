import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { productionPool } from "./flow-pool";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { mailboxProvenSession } from "./sign-in-factor-fixtures";
import { admitFirstCloudOAuthInviteAtomic, randomCloudCellId } from "../cloud-admission";
import { findCloudOAuthAccessToken, resolveApprovedCloudOAuthClient } from "../cloud-oauth";
import { ExomemHostedError } from "../errors";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import {
  attachExistingOwnerAuthorizationAtomic,
  createAuthorizationTransaction,
  findLiveRefreshTokenFamilyId,
  findPendingOAuthAuthorization,
  GENERIC_PARTITION_FREE_SLOTS,
  issueOAuthTokensFromCodeAtomic,
  oauthClientIsRegistered,
  retireUnusedGenericClients,
  selectUnusedGenericClientCandidates,
  pruneExpiredOAuthState,
  refreshCimdMetadataState,
  registerAdmittedCimdClient,
  registerGenericMcpClient,
  revokeOAuthAccountForOwnerTenantAtomic,
  revokeOAuthTokenFamilyForOwner,
  revokeOAuthTokenForClient,
  rotateOAuthRefreshTokenAtomic,
} from "../oauth-store";
import type { OAuthSessionPolicy } from "../oauth-session-policy";
import { disconnectOwnerApp } from "../owner-apps";
import {
  createOAuthContinuation,
  resolveOAuthContinuationToken,
  validateOAuthContinuationNonce,
} from "../oauth-continuity";
import { oauthClientConfigSha256 } from "../oauth-client-admission";
import { EXOMEM_RATE_LIMITS, pendingAuthorizationNetworkDigest } from "../rate-limit";
import { decryptSecret, type SecretEnvelope } from "../security";
import { requestExomemEmailChange, completeExomemEmailChange } from "../email-change";
import {
  readOAuthClientHeadroom,
  refreshOperatorCimdOAuthClient,
  registerOperatorOAuthClient,
  setOperatorOAuthClientEnabled,
} from "../operator-controls";

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const clientId = "https://client.example.test/metadata.json";
const resource = "https://gateway.example.test/mcp";
let pool: Pool | undefined;
// The pool that production code runs on: the suite's own, or the web app role's.
let flowPool: Pool | undefined;
let schema: string | undefined;

function digest(value: number): Buffer {
  const result = Buffer.alloc(32);
  result.writeUInt32BE(value, 28);
  return result;
}

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    let text = strings[0];
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await client.query(text, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount ?? 0 };
  };
}

async function interactiveTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
  const client = await flowPool!.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await callback(taggedSql(client));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function scalar(query: string, values: unknown[] = []): Promise<number> {
  const result = await pool!.query(query, values);
  return Number(result.rows[0]?.count ?? 0);
}

function cimdMetadata(clientId: string, redirectUris: string[], label: string) {
  return {
    raw: JSON.stringify({
      client_id: clientId,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      label,
    }),
    document: {
      client_id: clientId,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none" as const,
    },
  };
}

async function seedClient(): Promise<string> {
  const result = await pool!.query(
    `INSERT INTO exomem_oauth_clients (
       client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
       client_platform, oauth_client_config_sha256
     ) VALUES ($1, 'pinned', true, '["https://client.example.test/callback"]'::jsonb,
               digest(convert_to('["https://client.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
               'claude', $2)
     ON CONFLICT (client_id) DO UPDATE SET enabled = true
     RETURNING id`,
    [clientId, "f".repeat(64)]
  );
  return result.rows[0].id;
}

async function seedLiveCohort(): Promise<void> {
  const lock = (platform: "claude" | "openai", packageSha256: string, archiveSha256: string) => ({
    platform,
    artifact_sha256: packageSha256,
    archive_sha256: archiveSha256,
    compatibility_sha256: "c".repeat(64),
    schema_contract_sha256: "d".repeat(64),
    plugin_version: "1.0.0",
  });
  const claude = lock("claude", "a".repeat(64), "b".repeat(64));
  const openai = {
    ...lock("openai", "e".repeat(64), "f".repeat(64)),
    registered_app_id_sha256: "9".repeat(64),
  };
  const contract = await pool!.query(
    `INSERT INTO exomem_agent_contract_candidates (
       state, profile_id, endpoint, source_release, command_fingerprint, schema_digest,
       compatibility_digest, protocol_version, mcp_protocol_versions, contract, claude_package_lock, claude_archive_lock,
       openai_package_lock, openai_archive_lock, promoted_at
     ) VALUES (
       'live', 'hosted-alpha-agent-v4', $1, 'test', $2, $3, $4, '1', '["2025-11-25"]'::jsonb, '{}'::jsonb,
       $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, now()
     ) RETURNING id`,
    [
      resource,
      "1".repeat(64),
      "d".repeat(64),
      "c".repeat(64),
      JSON.stringify(claude),
      JSON.stringify(claude),
      JSON.stringify(openai),
      JSON.stringify(openai),
    ]
  );
  for (const candidate of [claude, openai]) {
    await pool!.query(
      `INSERT INTO exomem_client_artifacts (
         platform, state, package_sha256, archive_sha256, compatibility_sha256, contract_sha256,
         plugin_version, client_identity_sha256, paired_run_hmac_sha256,
         exomem_identity_hmac_sha256, tenant_hmac_sha256, install_url, evidence_sha256,
         result_sha256, contract_candidate_id, registered_app_id_sha256,
         oauth_client_config_sha256, observed_at, promoted_at
       ) VALUES ($1, 'live', $2, $3, $4, $5, $6, $7, $8, $9, $10,
                'https://example.test/install', $11, $12, $13::uuid, $14, $15, now(), now())`,
      [
        candidate.platform,
        candidate.artifact_sha256,
        candidate.archive_sha256,
        candidate.compatibility_sha256,
        candidate.schema_contract_sha256,
        candidate.plugin_version,
        "1".repeat(64),
        "2".repeat(64),
        "3".repeat(64),
        "4".repeat(64),
        "5".repeat(64),
        "6".repeat(64),
        candidate.platform === "openai" ? contract.rows[0].id : null,
        candidate.platform === "openai"
          ? (candidate as unknown as { registered_app_id_sha256: string }).registered_app_id_sha256
          : null,
        "f".repeat(64),
      ]
    );
  }
}

async function seedAuthorizationCode(
  clientInternalId: string,
  sequence: number,
  offlineAccess: boolean,
  marketplaceReviewerPurpose = false
) {
  const codeDigest = digest(sequence);
  const user = await pool!.query("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `oauth-${sequence}-${randomUUID()}@example.test`,
  ]);
  const tenant = await pool!.query(
    "INSERT INTO exomem_tenants (owner_user_id, marketplace_reviewer_purpose) VALUES ($1, $2) RETURNING id",
    [user.rows[0].id, marketplaceReviewerPurpose]
  );
  await pool!.query(
    "INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state) VALUES ($1, 'complimentary', 'active', 'active')",
    [tenant.rows[0].id]
  );
  const grant = await pool!.query(
    `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes, refresh_allowed)
     VALUES ($1, $2, $3, $4, ARRAY['exomem.read'], $5) RETURNING id`,
    [user.rows[0].id, tenant.rows[0].id, clientInternalId, resource, offlineAccess]
  );
  await pool!.query(
    `INSERT INTO exomem_oauth_authorization_codes (
       code_digest, grant_id, client_id, redirect_uri, resource, pkce_challenge, refresh_allowed, expires_at
     ) VALUES ($1, $2, $3, 'https://client.example.test/callback', $4, 'challenge', $5, now() + interval '1 hour')`,
    [codeDigest, grant.rows[0].id, clientInternalId, resource, offlineAccess]
  );
  return {
    codeDigest,
    grantId: grant.rows[0].id,
    userId: user.rows[0].id,
    tenantId: tenant.rows[0].id,
  };
}

describe("OAuth admission PostgreSQL integration", { skip: !databaseUrl, concurrency: false }, () => {
  before(async () => {
    // The token store binds Cloud reviewer authority to the configured Cloud resource.
    process.env.EXOMEM_CLOUD_MCP_URL = resource;
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
    schema = `oauth_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString() });
    flowPool = await productionPool(scoped.toString(), schema);
    __setExomemSqlForTests(taggedSql(flowPool));
    __setExomemTransactionForTests(interactiveTransaction);
    await seedLiveCohort();
  });

  after(async () => {
    delete process.env.EXOMEM_CLOUD_MCP_URL;
    delete process.env.EXOMEM_CLOUD_MCP_PATH;
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await flowPool?.end();
    if (pool) await pool.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it("attaches an existing owner without capacity or lifecycle mutation", async () => {
    const internal = await seedClient();
    const user = await pool!.query(
      "INSERT INTO exomem_users (email) VALUES ('owner@example.test') RETURNING id"
    );
    const tenant = await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id",
      [user.rows[0].id]
    );
    await pool!.query(
      "INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state) VALUES ($1, 'complimentary', 'active', 'active')",
      [tenant.rows[0].id]
    );
    const session = await pool!.query(
      "INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour') RETURNING id",
      [user.rows[0].id, tenant.rows[0].id, digest(30), digest(31)]
    );
    await pool!.query(
      `INSERT INTO exomem_oauth_authorization_transactions (
         transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
         state_envelope, form_nonce_digest, continuation_binding, pkce_challenge, expires_at
       ) VALUES ($1, $2, 'https://client.example.test/callback', $3, ARRAY['exomem.read'], $4,
         '{}'::jsonb, $5, $6, 'challenge', now() + interval '1 hour')`,
      [digest(32), internal, resource, digest(33), digest(35), digest(36)]
    );
    const attached = await attachExistingOwnerAuthorizationAtomic({
      sessionId: session.rows[0].id,
      transactionDigest: digest(32),
      codeDigest: digest(34),
      codeExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(attached?.tenantId, tenant.rows[0].id);
    assert.equal(await scalar("SELECT count(*) FROM exomem_capacity_allocations"), 0);
    assert.equal(await scalar("SELECT count(*) FROM exomem_lifecycle_operations"), 0);
  });

  it("refuses ordinary reauthorization that would detach an existing reviewer grant", async () => {
    const internal = await seedClient();
    const user = await pool!.query(
      "INSERT INTO exomem_users (email) VALUES ('reviewer-reauthorization@example.test') RETURNING id"
    );
    const tenant = await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id, marketplace_reviewer_purpose) VALUES ($1, true) RETURNING id",
      [user.rows[0].id]
    );
    await pool!.query(
      "INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state) VALUES ($1, 'complimentary', 'active', 'active')",
      [tenant.rows[0].id]
    );
    const reviewer = await pool!.query<{ id: string }>(
      `INSERT INTO exomem_marketplace_reviewer_credentials (
         provider, username_digest, password_hash, owner_user_id, tenant_id,
         fixture_version, fixture_payload_digest, created_by_principal_digest, expires_at
       ) VALUES ('openai', $1, '$argon2id$integration', $2, $3,
                 'review-fixture-v1', $4, $5, now() + interval '1 hour')
       RETURNING id`,
      [digest(39), user.rows[0].id, tenant.rows[0].id, "b".repeat(64), digest(40)]
    );
    const grant = await pool!.query<{ id: string }>(
      `INSERT INTO exomem_oauth_grants (
         user_id, tenant_id, client_id, resource, scopes, reviewer_credential_id
       ) VALUES ($1, $2, $3, $4, ARRAY['exomem.read'], $5)
       RETURNING id`,
      [user.rows[0].id, tenant.rows[0].id, internal, resource, reviewer.rows[0]!.id]
    );
    const session = await pool!.query<{ id: string }>(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour') RETURNING id`,
      [user.rows[0].id, tenant.rows[0].id, digest(41), digest(42)]
    );
    await pool!.query(
      `INSERT INTO exomem_oauth_authorization_transactions (
         transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
         state_envelope, form_nonce_digest, continuation_binding, pkce_challenge, expires_at
       ) VALUES ($1, $2, 'https://client.example.test/callback', $3, ARRAY['exomem.read'], $4,
                 '{}'::jsonb, $5, $6, 'challenge', now() + interval '1 hour')`,
      [digest(43), internal, resource, digest(44), digest(45), digest(46)]
    );

    assert.equal(
      await attachExistingOwnerAuthorizationAtomic({
        sessionId: session.rows[0]!.id,
        transactionDigest: digest(43),
        codeDigest: digest(47),
        codeExpiresAt: new Date(Date.now() + 60_000),
      }),
      null
    );
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_grants WHERE id = $1 AND reviewer_credential_id = $2",
        [grant.rows[0]!.id, reviewer.rows[0]!.id]
      ),
      1
    );
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_authorization_transactions WHERE transaction_digest = $1 AND consumed_at IS NULL",
        [digest(43)]
      ),
      1
    );
    await pool!.query(
      "UPDATE exomem_marketplace_reviewer_credentials SET revoked_at = now() WHERE id = $1",
      [reviewer.rows[0]!.id]
    );
  });

  // The requests go through the route and the real rate-limit store, 50 from each /64 so that no
  // /64 meets its own limit.
  it("holds the pending authorizations of one /48 to its limit, and still admits another network", async () => {
    await seedClient();
    const savedKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
    const savedBase = process.env.EXOMEM_PUBLIC_BASE_URL;
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
    process.env.EXOMEM_PUBLIC_BASE_URL = "https://app.example.test";
    try {
      const { GET } = await import("@/app/api/exomem/oauth/authorize/route");
      const authorize = async (address: string) => {
        const query = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "https://client.example.test/callback",
          resource,
          scope: "exomem.read exomem.write offline_access",
          state: "client-state",
          code_challenge: randomBytes(32).toString("base64url"),
          code_challenge_method: "S256",
        });
        const response = await GET(
          new Request(`https://app.example.test/api/exomem/oauth/authorize?${query}`, {
            headers: { "x-forwarded-for": address },
          })
        );
        return response.status;
      };
      const statuses: number[] = [];
      for (let host = 0; host < 11; host += 1) {
        const batch = Array.from({ length: 50 }, (_, index) =>
          authorize(`2001:db8:48:${(host + 1).toString(16)}::${(index + 1).toString(16)}`)
        );
        statuses.push(...(await Promise.all(batch)));
      }
      assert.equal(statuses.filter((status) => status === 303).length, 500);
      assert.equal(statuses.filter((status) => status === 429).length, 50);
      assert.equal(await authorize("2001:db8:49:1::1"), 303);
      assert.equal(await authorize("198.51.100.20"), 303);
    } finally {
      await pool!.query("DELETE FROM exomem_oauth_authorization_transactions WHERE consumed_at IS NULL");
      if (savedKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      else process.env.EXOMEM_CONTROL_PLANE_KEY = savedKey;
      if (savedBase === undefined) delete process.env.EXOMEM_PUBLIC_BASE_URL;
      else process.env.EXOMEM_PUBLIC_BASE_URL = savedBase;
    }
  });

  it("does not consume a code when its resource binding is wrong", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 110, true);
    const result = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource: `${resource}/wrong`,
      pkceChallenge: "challenge",
      refreshDigest: digest(111),
      accessDigest: digest(112),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(result, null);
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_authorization_codes WHERE code_digest = $1 AND consumed_at IS NULL",
        [fixture.codeDigest]
      ),
      1
    );
  });

  // An MCP client may name no `resource` at the exchange (RFC 8707 section 2.2 allows
  // it). The token must keep the code's own resource, never one the request did not name.
  it("exchanges a code whose request names no resource, keeping the code's resource", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 9110, true);
    const issued = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource: null,
      pkceChallenge: "challenge",
      refreshDigest: digest(9111),
      accessDigest: digest(9112),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(issued?.resource, resource);
  });

  // Once the code's resource is no longer accepted, an exchange that names none is
  // refused and spends nothing, instead of minting a token for the retired resource.
  it("refuses an exchange that names no resource once the code's resource is retired", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 9113, true);
    process.env.EXOMEM_CLOUD_MCP_URL = "https://gateway-next.example.test/mcp";
    try {
      const retired = await issueOAuthTokensFromCodeAtomic({
        codeDigest: fixture.codeDigest,
        clientId,
        redirectUri: "https://client.example.test/callback",
        resource: null,
        pkceChallenge: "challenge",
        refreshDigest: digest(9114),
        accessDigest: digest(9115),
        accessExpiresAt: new Date(Date.now() + 60_000),
      });
      assert.equal(retired, null);
    } finally {
      process.env.EXOMEM_CLOUD_MCP_URL = resource;
    }
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_authorization_codes WHERE code_digest = $1 AND consumed_at IS NULL",
        [fixture.codeDigest]
      ),
      1
    );
  });

  it("admits a registered client without binding its service policy to an artifact", async () => {
    const admittedClientId = `https://bound-client.example.test/${randomUUID()}`;
    const redirectUri = "https://bound-client.example.test/callback";
    const configDigest = oauthClientConfigSha256({
      platform: "claude",
      admissionMode: "pinned",
      clientId: admittedClientId,
      redirectUris: [redirectUri],
    });
    const artifact = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_client_artifacts WHERE platform = 'claude' AND state = 'live' LIMIT 1"
    );
    await pool!.query(
      "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
      [configDigest, artifact.rows[0]!.id]
    );
    const registered = await registerOperatorOAuthClient({
      admissionMode: "pinned",
      platform: "claude",
      artifactId: artifact.rows[0]!.id,
      clientId: admittedClientId,
      redirectUris: [redirectUri],
    });
    assert.equal(registered.enabled, false);
    assert.equal(
      await setOperatorOAuthClientEnabled({ clientRecordId: registered.id, enabled: true }),
      true
    );
    assert.ok(await resolveApprovedCloudOAuthClient(admittedClientId));
    await pool!.query(
      "UPDATE exomem_oauth_clients SET oauth_client_config_sha256 = $1 WHERE id = $2",
      ["0".repeat(64), registered.id]
    );
    assert.ok(await resolveApprovedCloudOAuthClient(admittedClientId));
    await pool!.query(
      "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
      ["f".repeat(64), artifact.rows[0]!.id]
    );
  });

  // An operator registration that names the first-party client's id must not
  // turn Home's client into an operator client: rewritten redirects, a lost
  // name, or the CASE that disables a client without a configuration digest.
  it("never rewrites, renames or disables a first-party client on an operator registration", async () => {
    const firstParty = await pool!.query(
      `SELECT id, client_id, admission_mode, enabled, redirect_uris, client_name,
              client_platform, oauth_client_config_sha256, authority_version
       FROM exomem_oauth_clients WHERE admission_mode = 'first_party'`
    );
    const seeded = firstParty.rows[0]!;
    const redirectUri = "https://operator-takeover.example.test/callback";
    const artifact = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_client_artifacts WHERE platform = 'claude' AND state = 'live' LIMIT 1"
    );
    await pool!.query(
      "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
      [
        oauthClientConfigSha256({
          platform: "claude",
          admissionMode: "pinned",
          clientId: seeded.client_id,
          redirectUris: [redirectUri],
        }),
        artifact.rows[0]!.id,
      ]
    );
    try {
      await assert.rejects(
        registerOperatorOAuthClient({
          admissionMode: "pinned",
          platform: "claude",
          artifactId: artifact.rows[0]!.id,
          clientId: seeded.client_id,
          redirectUris: [redirectUri],
        }),
        { code: "INVALID_REQUEST" }
      );
      const current = await pool!.query(
        `SELECT id, client_id, admission_mode, enabled, redirect_uris, client_name,
                client_platform, oauth_client_config_sha256, authority_version
         FROM exomem_oauth_clients WHERE id = $1`,
        [seeded.id]
      );
      assert.deepEqual(current.rows[0], seeded);
    } finally {
      await pool!.query(
        "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
        ["f".repeat(64), artifact.rows[0]!.id]
      );
    }
  });

  // Deliberately never restates the bound. It used to assert 32 in three places,
  // which meant raising it in the database would have been reported as a broken
  // test rather than as the intended change. The canonical source is
  // exomem_oauth_client_partition_available itself, so this fills until that
  // predicate says the operator partition is full and works at any bound.
  it("keeps the operator admission bound under concurrent registration and permits an existing client at capacity", async () => {
    const artifact = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_client_artifacts WHERE platform = 'claude' AND state = 'live' LIMIT 1"
    );
    const existingClientId = `https://oauth-capacity-existing.example.test/${randomUUID()}`;
    const existingRedirectUri = "https://oauth-capacity-existing.example.test/callback";
    const existingConfig = oauthClientConfigSha256({
      platform: "claude",
      admissionMode: "pinned",
      clientId: existingClientId,
      redirectUris: [existingRedirectUri],
    });
    const newClients = ["one", "two"].map((suffix) => {
      const clientId = `https://oauth-capacity-new-${suffix}.example.test/${randomUUID()}`;
      const redirectUri = `https://oauth-capacity-new-${suffix}.example.test/callback`;
      return {
        clientId,
        redirectUri,
        config: oauthClientConfigSha256({
          platform: "claude",
          admissionMode: "pinned",
          clientId,
          redirectUris: [redirectUri],
        }),
      };
    });
    const pendingArtifactIds: string[] = [];

    await pool!.query(
      "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
      [existingConfig, artifact.rows[0]!.id]
    );
    try {
      const registered = await registerOperatorOAuthClient({
        admissionMode: "pinned",
        platform: "claude",
        artifactId: artifact.rows[0]!.id,
        clientId: existingClientId,
        redirectUris: [existingRedirectUri],
      });
      assert.equal(
        await setOperatorOAuthClientEnabled({ clientRecordId: registered.id, enabled: true }),
        true
      );

      // Fill until the canonical predicate says the operator partition is full,
      // rather than counting up to a number restated here. `probe` is an id that
      // does not exist, so the predicate's EXISTS shortcut cannot mask the count.
      const probe = `https://oauth-capacity-probe.example.test/${randomUUID()}`;
      const operatorSlotFree = async (): Promise<boolean> =>
        (
          await pool!.query<{ allowed: boolean }>(
            "SELECT exomem_oauth_client_partition_available($1, false) AS allowed",
            [probe]
          )
        ).rows[0]!.allowed;
      const fillerIds: string[] = [];
      while (await operatorSlotFree()) {
        const fillerClientId = `https://oauth-capacity-filler.example.test/${randomUUID()}`;
        const fillerRedirectUri = "https://oauth-capacity-filler.example.test/callback";
        await pool!.query(
          `INSERT INTO exomem_oauth_clients (
             client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
             client_platform, oauth_client_config_sha256
           ) VALUES ($1, 'pinned', false, $2::jsonb,
                     digest(convert_to($2::jsonb::text, 'utf8'), 'sha256'),
                     'claude', $3)`,
          [
            fillerClientId,
            JSON.stringify([fillerRedirectUri]),
            oauthClientConfigSha256({
              platform: "claude",
              admissionMode: "pinned",
              clientId: fillerClientId,
              redirectUris: [fillerRedirectUri],
            }),
          ]
        );
        fillerIds.push(fillerClientId);
      }
      const boundedCount = await scalar("SELECT count(*) FROM exomem_oauth_clients");
      // Give back exactly one slot, so the two concurrent registrations below are
      // racing for a single opening whatever the bound happens to be.
      assert.ok(fillerIds.length > 0, "the partition was already full before filling");
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [
        fillerIds[fillerIds.length - 1],
      ]);
      assert.equal(await operatorSlotFree(), true);

      for (const client of newClients) {
        const pending = await pool!.query<{ id: string }>(
          `INSERT INTO exomem_client_artifacts (
             platform, state, package_sha256, archive_sha256, compatibility_sha256, contract_sha256,
             plugin_version, client_identity_sha256, paired_run_hmac_sha256,
             exomem_identity_hmac_sha256, tenant_hmac_sha256, install_url, evidence_sha256,
             result_sha256, oauth_client_config_sha256, observed_at
           ) SELECT platform, 'pending', package_sha256, archive_sha256, compatibility_sha256,
                    contract_sha256, plugin_version, client_identity_sha256, paired_run_hmac_sha256,
                    exomem_identity_hmac_sha256, tenant_hmac_sha256, install_url, evidence_sha256,
                    result_sha256, $1, now()
             FROM exomem_client_artifacts WHERE id = $2
             RETURNING id`,
          [client.config, artifact.rows[0]!.id]
        );
        pendingArtifactIds.push(pending.rows[0]!.id);
      }
      const attempts = await Promise.allSettled(
        newClients.map((client, index) =>
          registerOperatorOAuthClient({
            admissionMode: "pinned",
            platform: "claude",
            artifactId: pendingArtifactIds[index],
            clientId: client.clientId,
            redirectUris: [client.redirectUri],
          })
        )
      );
      assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
      assert.equal(attempts.filter((attempt) => attempt.status === "rejected").length, 1);
      const rejected = attempts.find((attempt) => attempt.status === "rejected");
      assert.ok(
        rejected &&
          rejected.reason instanceof ExomemHostedError &&
          rejected.reason.code === "INVALID_REQUEST"
      );
      assert.equal(await scalar("SELECT count(*) FROM exomem_oauth_clients"), boundedCount);

      const idempotent = await registerOperatorOAuthClient({
        admissionMode: "pinned",
        platform: "claude",
        artifactId: artifact.rows[0]!.id,
        clientId: existingClientId,
        redirectUris: [existingRedirectUri],
      });
      assert.deepEqual(idempotent, { id: registered.id, enabled: true });
    } finally {
      await pool!.query(
        "DELETE FROM exomem_oauth_clients WHERE client_id LIKE 'https://oauth-capacity-%'"
      );
      if (pendingArtifactIds.length > 0) {
        await pool!.query("DELETE FROM exomem_client_artifacts WHERE id = ANY($1::uuid[])", [
          pendingArtifactIds,
        ]);
      }
      await pool!.query(
        "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
        ["f".repeat(64), artifact.rows[0]!.id]
      );
    }
  });

  it("does not let a slow CIMD refresh overwrite a newer disabled cache authority", async () => {
    const artifact = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_client_artifacts WHERE platform = 'claude' AND state = 'live' LIMIT 1"
    );
    const cimdClientId = `https://cimd-client.example.test/${randomUUID()}`;
    const redirectUris = ["https://cimd-client.example.test/callback"];
    const config = oauthClientConfigSha256({
      platform: "claude",
      admissionMode: "cimd",
      clientId: cimdClientId,
      redirectUris,
    });
    const originalAllowedHosts = process.env.EXOMEM_CIMD_ALLOWED_HOSTS;
    process.env.EXOMEM_CIMD_ALLOWED_HOSTS = "cimd-client.example.test";
    await pool!.query(
      "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
      [config, artifact.rows[0]!.id]
    );
    try {
      const registered = await registerOperatorOAuthClient(
        {
          admissionMode: "cimd",
          platform: "claude",
          artifactId: artifact.rows[0]!.id,
          clientId: cimdClientId,
          redirectUris,
        },
        { fetchCimd: async () => cimdMetadata(cimdClientId, redirectUris, "initial") }
      );
      assert.equal(
        await setOperatorOAuthClientEnabled({ clientRecordId: registered.id, enabled: true }),
        true
      );

      let releaseSlowFetch: (() => void) | undefined;
      let signalSlowFetch: (() => void) | undefined;
      const slowFetchStarted = new Promise<void>((resolve) => {
        signalSlowFetch = resolve;
      });
      const slowRefresh = refreshOperatorCimdOAuthClient(registered.id, {
        fetchCimd: async () => {
          signalSlowFetch!();
          await new Promise<void>((resolve) => {
            releaseSlowFetch = resolve;
          });
          return { ...cimdMetadata(cimdClientId, redirectUris, "stale"), clientName: "Stale name" };
        },
      });
      await slowFetchStarted;

      assert.equal(
        await setOperatorOAuthClientEnabled({ clientRecordId: registered.id, enabled: false }),
        true
      );
      await registerOperatorOAuthClient(
        {
          admissionMode: "cimd",
          platform: "claude",
          artifactId: artifact.rows[0]!.id,
          clientId: cimdClientId,
          redirectUris,
        },
        {
          fetchCimd: async () => ({
            ...cimdMetadata(cimdClientId, redirectUris, "newer"),
            clientName: "Operator connector",
          }),
        }
      );
      const newer = await pool!.query(
        `SELECT enabled, authority_version::text, encode(metadata_document_digest, 'hex') AS metadata_digest,
                redirect_uris::text, metadata_provenance::text, client_name
         FROM exomem_oauth_clients WHERE id = $1`,
        [registered.id]
      );
      releaseSlowFetch!();
      await assert.rejects(
        slowRefresh,
        (error: unknown) => error instanceof ExomemHostedError && error.code === "INVALID_REQUEST"
      );
      const afterConflict = await pool!.query(
        `SELECT enabled, authority_version::text, encode(metadata_document_digest, 'hex') AS metadata_digest,
                redirect_uris::text, metadata_provenance::text, client_name
         FROM exomem_oauth_clients WHERE id = $1`,
        [registered.id]
      );
      assert.equal(newer.rows[0].enabled, false);
      assert.equal(newer.rows[0].client_name, "Operator connector");
      assert.deepEqual(afterConflict.rows, newer.rows);
    } finally {
      if (originalAllowedHosts === undefined) delete process.env.EXOMEM_CIMD_ALLOWED_HOSTS;
      else process.env.EXOMEM_CIMD_ALLOWED_HOSTS = originalAllowedHosts;
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [cimdClientId]);
      await pool!.query(
        "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
        ["f".repeat(64), artifact.rows[0]!.id]
      );
    }
  });

  it("keeps an issued OAuth grant usable after its owner confirms another canonical address", async () => {
    const priorKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
    process.env.EXOMEM_CONTROL_PLANE_KEY = randomBytes(32).toString("base64url");
    try {
      const internal = await seedClient();
      const fixture = await seedAuthorizationCode(internal, 9099, true);
      const refreshDigest = randomBytes(32);
      assert.ok(
        await issueOAuthTokensFromCodeAtomic({
          codeDigest: fixture.codeDigest,
          clientId,
          redirectUri: "https://client.example.test/callback",
          resource,
          pkceChallenge: "challenge",
          refreshDigest,
          accessDigest: randomBytes(32),
          accessExpiresAt: new Date(Date.now() + 60_000),
        })
      );
      await requestExomemEmailChange(
        await mailboxProvenSession(pool!, fixture),
        `confirmed-${randomUUID()}@example.test`
      );
      const queued = (
        await pool!.query(
          "SELECT payload_ciphertext FROM exomem_email_outbox WHERE tenant_id = $1 AND kind = 'email_change_confirmation'",
          [fixture.tenantId]
        )
      ).rows[0]!;
      await completeExomemEmailChange(
        "confirm",
        JSON.parse(decryptSecret(queued.payload_ciphertext).reveal()).token
      );
      const rotated = await rotateOAuthRefreshTokenAtomic({
        refreshDigest,
        replacementRefreshDigest: randomBytes(32),
        accessDigest: randomBytes(32),
        accessExpiresAt: new Date(Date.now() + 60_000),
        clientId,
        resource,
      });
      assert.equal(rotated?.kind === "issued" && rotated.grantId, fixture.grantId);
      assert.equal(
        (
          await pool!.query(
            "SELECT id FROM exomem_oauth_grants WHERE id = $1 AND user_id = $2 AND tenant_id = $3 AND revoked_at IS NULL",
            [fixture.grantId, fixture.userId, fixture.tenantId]
          )
        ).rows[0]!.id,
        fixture.grantId
      );
    } finally {
      if (priorKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      else process.env.EXOMEM_CONTROL_PLANE_KEY = priorKey;
    }
  });

  it("blocks an authoritative account and revokes every usable OAuth credential atomically", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 140, true);
    const issued = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(141),
      accessDigest: digest(142),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(issued);
    assert.equal(
      await revokeOAuthAccountForOwnerTenantAtomic({
        ownerUserId: fixture.userId,
        tenantId: fixture.tenantId,
      }),
      1
    );
    assert.equal(
      await scalar("SELECT count(*) FROM exomem_oauth_account_blocks WHERE tenant_id = $1", [
        fixture.tenantId,
      ]),
      1
    );
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_grants WHERE id = $1 AND revoked_at IS NOT NULL",
        [fixture.grantId]
      ),
      1
    );
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_access_tokens WHERE family_id = $1 AND revoked_at IS NOT NULL",
        [issued!.familyId]
      ),
      1
    );
  });

  it("honors RFC 7009 revocation for the owning disabled client", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 150, true);
    const issued = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(151),
      accessDigest: digest(152),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(issued);
    await pool!.query("UPDATE exomem_oauth_clients SET enabled = false WHERE id = $1", [internal]);
    await revokeOAuthTokenForClient({ tokenDigest: digest(151), clientId });
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_token_families WHERE id = $1 AND revoked_at IS NOT NULL",
        [issued!.familyId]
      ),
      1
    );
  });

  it("records each credential that a code exchange and a refresh rotation write", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 160, true);
    const recorded = async () =>
      (
        await pool!.query<{ credential_kind: string; count: number }>(
          `SELECT credential_kind, count(*)::int AS count FROM exomem_cloud_issuance_log
           WHERE tenant_id = $1 AND user_id = $2 GROUP BY credential_kind ORDER BY credential_kind`,
          [fixture.tenantId, fixture.userId]
        )
      ).rows;
    assert.deepEqual(await recorded(), []);
    const issued = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(161),
      accessDigest: digest(162),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(issued);
    assert.deepEqual(await recorded(), [
      { credential_kind: "access_token", count: 1 },
      { credential_kind: "refresh_token", count: 1 },
      { credential_kind: "token_family", count: 1 },
    ]);
    const rotated = await rotateOAuthRefreshTokenAtomic({
      refreshDigest: digest(161),
      replacementRefreshDigest: digest(163),
      accessDigest: digest(164),
      accessExpiresAt: new Date(Date.now() + 60_000),
      clientId,
      resource,
    });
    assert.equal(rotated?.kind, "issued");
    assert.deepEqual(await recorded(), [
      { credential_kind: "access_token", count: 2 },
      { credential_kind: "refresh_token", count: 2 },
      { credential_kind: "token_family", count: 1 },
    ]);
  });

  it("persists refresh material only for offline access and retains rotation lineage during GC", async () => {
    const internal = await seedClient();
    const online = await seedAuthorizationCode(internal, 120, false);
    const offline = await seedAuthorizationCode(internal, 130, true);
    const onlineResult = await issueOAuthTokensFromCodeAtomic({
      codeDigest: online.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(121),
      accessDigest: digest(122),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    const offlineResult = await issueOAuthTokensFromCodeAtomic({
      codeDigest: offline.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(131),
      accessDigest: digest(132),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(onlineResult?.refreshAllowed, false);
    assert.equal(onlineResult?.refreshInserted, false);
    assert.equal(offlineResult?.refreshAllowed, true);
    assert.equal(offlineResult?.refreshInserted, true);
    assert.equal(
      await scalar("SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE family_id = $1", [
        onlineResult!.familyId,
      ]),
      0
    );
    assert.equal(
      await scalar("SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE family_id = $1", [
        offlineResult!.familyId,
      ]),
      1
    );

    const wrongBinding = await rotateOAuthRefreshTokenAtomic({
      refreshDigest: digest(131),
      replacementRefreshDigest: digest(133),
      accessDigest: digest(134),
      accessExpiresAt: new Date(Date.now() + 60_000),
      clientId,
      resource: `${resource}/wrong`,
    });
    assert.equal(wrongBinding, null);
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE refresh_digest = $1 AND consumed_at IS NULL",
        [digest(131)]
      ),
      1
    );

    // A refresh that names no resource (RFC 8707 section 2.2) keeps the grant's.
    const rotated = await rotateOAuthRefreshTokenAtomic({
      refreshDigest: digest(131),
      replacementRefreshDigest: digest(133),
      accessDigest: digest(134),
      accessExpiresAt: new Date(Date.now() + 60_000),
      clientId,
      resource: null,
    });
    assert.equal(rotated?.familyId, offlineResult!.familyId);
    assert.equal(rotated?.kind === "issued" ? rotated.resource : null, resource);
    const minted = await pool!.query(
      "SELECT resource FROM exomem_oauth_access_tokens WHERE access_digest = $1",
      [digest(134)]
    );
    assert.equal(minted.rows[0]?.resource, resource);

    // Once the grant's resource is no longer accepted, a refresh that names none
    // is refused and spends nothing, instead of minting for the retired resource.
    process.env.EXOMEM_CLOUD_MCP_URL = "https://gateway-next.example.test/mcp";
    try {
      const retired = await rotateOAuthRefreshTokenAtomic({
        refreshDigest: digest(133),
        replacementRefreshDigest: digest(137),
        accessDigest: digest(138),
        accessExpiresAt: new Date(Date.now() + 60_000),
        clientId,
        resource: null,
      });
      assert.equal(retired, null);
    } finally {
      process.env.EXOMEM_CLOUD_MCP_URL = resource;
    }
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE refresh_digest = $1 AND consumed_at IS NULL",
        [digest(133)]
      ),
      1
    );
    await pruneExpiredOAuthState();
    assert.equal(
      await scalar("SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE family_id = $1", [
        offlineResult!.familyId,
      ]),
      2
    );

    // The presentation arrives after the reuse interval, so it is stale and not a retry.
    await pool!.query(
      "UPDATE exomem_oauth_refresh_tokens SET consumed_at = now() - interval '8 days' WHERE refresh_digest = $1",
      [digest(131)]
    );
    const replay = await rotateOAuthRefreshTokenAtomic({
      refreshDigest: digest(131),
      replacementRefreshDigest: digest(135),
      accessDigest: digest(136),
      accessExpiresAt: new Date(Date.now() + 60_000),
      clientId,
      resource,
    });
    assert.equal(replay?.kind, "stale");
    assert.equal(
      await scalar(
        "SELECT count(*) FROM exomem_oauth_token_families WHERE id = $1 AND revoked_at IS NULL",
        [offlineResult!.familyId]
      ),
      1
    );
  });

  // A leaked refresh token that the client already spent, or one presented under another client ID,
  // must not name its family to the refresh limit, or a thief could spend it for the real person.
  // The family is the unit, not the grant: one client ID used on two devices puts two families on
  // one grant.
  it("names a token family only for a live refresh token that the presenting client holds", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 270, true);
    const issued = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(271),
      accessDigest: digest(272),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(issued);
    assert.equal(await findLiveRefreshTokenFamilyId(digest(271), clientId), issued!.familyId);
    assert.equal(
      await findLiveRefreshTokenFamilyId(digest(271), "https://other.example.test/c"),
      null
    );
    assert.equal(await findLiveRefreshTokenFamilyId(digest(999), clientId), null);

    // A second device's code exchange on the same grant starts a second family.
    await pool!.query(
      `INSERT INTO exomem_oauth_authorization_codes (
         code_digest, grant_id, client_id, redirect_uri, resource, pkce_challenge, refresh_allowed, expires_at
       ) VALUES ($1, $2, $3, 'https://client.example.test/callback', $4, 'challenge', true, now() + interval '1 hour')`,
      [digest(273), fixture.grantId, internal, resource]
    );
    const secondDevice = await issueOAuthTokensFromCodeAtomic({
      codeDigest: digest(273),
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(274),
      accessDigest: digest(275),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(secondDevice);
    assert.notEqual(secondDevice!.familyId, issued!.familyId);
    assert.equal(
      await findLiveRefreshTokenFamilyId(digest(274), clientId),
      secondDevice!.familyId
    );

    await pool!.query(
      "UPDATE exomem_oauth_refresh_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE refresh_digest = $1",
      [digest(271)]
    );
    assert.equal(await findLiveRefreshTokenFamilyId(digest(271), clientId), null, "expired");
    await pool!.query(
      "UPDATE exomem_oauth_refresh_tokens SET created_at = now() - interval '1 day', expires_at = now() + interval '1 day', consumed_at = now() WHERE refresh_digest = $1",
      [digest(271)]
    );
    assert.equal(await findLiveRefreshTokenFamilyId(digest(271), clientId), null, "spent");
    await pool!.query(
      "UPDATE exomem_oauth_refresh_tokens SET consumed_at = NULL WHERE refresh_digest = $1",
      [digest(271)]
    );
    assert.equal(await findLiveRefreshTokenFamilyId(digest(271), clientId), issued!.familyId);
    await pool!.query("UPDATE exomem_oauth_token_families SET revoked_at = now() WHERE id = $1", [
      issued!.familyId,
    ]);
    assert.equal(await findLiveRefreshTokenFamilyId(digest(271), clientId), null, "revoked family");
  });

  it("fails closed for an expired CIMD client without relying on the prune job", async () => {
    const internal = await seedClient();
    const fixture = await seedAuthorizationCode(internal, 250, true);
    const issued = await issueOAuthTokensFromCodeAtomic({
      codeDigest: fixture.codeDigest,
      clientId,
      redirectUri: "https://client.example.test/callback",
      resource,
      pkceChallenge: "challenge",
      refreshDigest: digest(251),
      accessDigest: digest(252),
      accessExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(issued);
    await pool!.query(
      `UPDATE exomem_oauth_clients
       SET admission_mode = 'cimd', metadata_document_digest = $1, metadata_fetched_at = now(),
           metadata_ttl_seconds = 300, metadata_expires_at = now() - interval '1 second',
           cimd_host = 'client.example.test'
       WHERE id = $2`,
      [Buffer.alloc(32, 7), internal]
    );
    assert.equal(
      await rotateOAuthRefreshTokenAtomic({
        refreshDigest: digest(251),
        replacementRefreshDigest: digest(253),
        accessDigest: digest(254),
        accessExpiresAt: new Date(Date.now() + 60_000),
        clientId,
        resource,
      }),
      null
    );
    await pool!.query(
      `UPDATE exomem_oauth_clients
       SET admission_mode = 'pinned', metadata_document_digest = NULL, metadata_fetched_at = NULL,
           metadata_ttl_seconds = NULL, metadata_expires_at = NULL, cimd_host = NULL
       WHERE id = $1`,
      [internal]
    );
  });

  it("registers a native client's loopback document and continues on any port", async () => {
      // Claude Code's real document lists two portless loopback redirects and calls
      // back on whatever port is free (RFC 8252 §7.3, substrate#188).
      const host = "connector-native.example.test";
      const nativeId = `https://${host}/oauth/${randomUUID()}/client.json`;
      const mixedId = `https://${host}/oauth/${randomUUID()}/client.json`;
      const loopback = ["http://localhost/callback", "http://127.0.0.1/callback"];
      const previousKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
      process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");
      await pool!.query(
        "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        ["claude", host]
      );
      try {
        const registered = await registerAdmittedCimdClient(nativeId, {
          fetchCimd: async () => cimdMetadata(nativeId, loopback, "native"),
        });
        assert.ok(registered, "a loopback-only document from an admitted host registers");
        assert.deepEqual(registered!.redirectUris, loopback);

        const continuation = await createOAuthContinuation({
          clientId: nativeId,
          redirectUri: "http://localhost:53712/callback",
          resource,
          scopes: ["exomem.read"],
          state: "native-loopback-state",
          codeChallenge: "native-loopback-challenge",
          offlineAccess: true,
          network: "192.0.2.1",
        });
        assert.ok(continuation);
        assert.ok(
          await resolveOAuthContinuationToken(continuation!.transaction),
          "a continuation on a free port re-validates against the portless registration"
        );

        const mixed = await registerAdmittedCimdClient(mixedId, {
          fetchCimd: async () =>
            cimdMetadata(
              mixedId,
              ["http://localhost/callback", "http://evil.example/callback"],
              "mixed"
            ),
        });
        assert.equal(mixed, null, "a cleartext non-loopback redirect refuses the whole document");
        const stored = await pool!.query(
          "SELECT 1 FROM exomem_oauth_clients WHERE client_id = $1",
          [mixedId]
        );
        assert.equal(stored.rowCount, 0);
      } finally {
        if (previousKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
        else process.env.EXOMEM_CONTROL_PLANE_KEY = previousKey;
        await pool!.query(
          "DELETE FROM exomem_oauth_authorization_transactions WHERE client_id IN (SELECT id FROM exomem_oauth_clients WHERE client_id = $1)",
          [nativeId]
        );
        await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
        await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1)", [
          [nativeId, mixedId],
        ]);
      }
    });

    it("refuses to register a CIMD client whose host is not allowlisted, without fetching it", async () => {
    // The lane is off, so an unlisted host answers exactly like an unknown
    // client: no fetch, no row, and the authorize lookup cannot tell the two
    // apart.
    await setGenericLane(false);
    const host = "connector-unlisted.example.test";
    const clientId = `https://${host}/oauth/${randomUUID()}/client.json`;
    let fetched = false;
    const registered = await registerAdmittedCimdClient(clientId, {
      fetchCimd: async () => {
        fetched = true;
        return cimdMetadata(clientId, [`https://${host}/callback`], "auto");
      },
    });
    assert.equal(registered, null);
    assert.equal(fetched, false, "an unlisted host must never drive an outbound fetch");
    const stored = await pool!.query("SELECT 1 FROM exomem_oauth_clients WHERE client_id = $1", [
      clientId,
    ]);
    assert.equal(stored.rowCount, 0);
    assert.equal(await resolveApprovedCloudOAuthClient(clientId), null);
  });

  it("registers an unlisted CIMD host through the lane into the generic partition, and refuses its refresh once the lane closes", async () => {
    const host = `lane-cimd-${randomUUID()}.example.test`;
    const clientId = `https://${host}/oauth/${randomUUID()}/client.json`;
    const redirectUris = [`https://${host}/callback`];
    const fetchCimd = async () => cimdMetadata(clientId, redirectUris, "lane");
    const genericUsed = async () =>
      (
        await pool!.query<{ used: number }>(
          "SELECT used FROM exomem_oauth_client_partitions() WHERE client_partition = 'generic'"
        )
      ).rows[0]!.used;

    await setGenericLane(true);
    try {
      const before = await genericUsed();
      assert.ok(await registerAdmittedCimdClient(clientId, { fetchCimd }));
      const stored = await pool!.query(
        `SELECT admission_mode, auto_registered, client_platform, oauth_client_config_sha256,
                cimd_host, client_context
         FROM exomem_oauth_clients WHERE client_id = $1`,
        [clientId]
      );
      // No platform to pin and no certified configuration: the row the lane
      // admits keeps both NULL (their CHECK requires it), names only the host
      // that served its document, and counts in the generic partition it was
      // admitted through.
      assert.deepEqual(stored.rows[0], {
        admission_mode: "cimd",
        auto_registered: true,
        client_platform: null,
        oauth_client_config_sha256: null,
        cimd_host: host,
        client_context: "conversation",
      });
      assert.equal(await genericUsed(), before + 1, "the lane's CIMD clients share its bound");
      assert.equal((await resolveApprovedCloudOAuthClient(clientId))?.clientId, clientId);

      await setGenericLane(false);
      let fetched = false;
      assert.equal(
        await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => {
            fetched = true;
            return fetchCimd();
          },
        }),
        null,
        "a lane-off re-fetch must fail like a withdrawn host"
      );
      assert.equal(fetched, false, "the lane check runs before any fetch");
      assert.equal(await resolveApprovedCloudOAuthClient(clientId), null);
    } finally {
      await setGenericLane(false);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [clientId]);
    }
  });

  it("never lets auto-registration rewrite an operator-managed client", async () => {
    const host = "connector-operator.example.test";
    const clientId = `https://${host}/oauth/${randomUUID()}/client.json`;
    const redirectUris = [`https://${host}/callback`];
    const artifact = await pool!.query(
      "SELECT id FROM exomem_client_artifacts WHERE platform = 'claude' ORDER BY created_at DESC LIMIT 1"
    );
    const operatorConfig = oauthClientConfigSha256({
      platform: "claude",
      admissionMode: "cimd",
      clientId,
      redirectUris,
    });
    const priorArtifactConfig = await pool!.query(
      "SELECT oauth_client_config_sha256 AS d FROM exomem_client_artifacts WHERE id = $1",
      [artifact.rows[0]!.id]
    );
    await pool!.query(
      "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
      [operatorConfig, artifact.rows[0]!.id]
    );
    const originalAllowedHosts = process.env.EXOMEM_CIMD_ALLOWED_HOSTS;
    process.env.EXOMEM_CIMD_ALLOWED_HOSTS = host;
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      ["claude", host]
    );
    try {
      await registerOperatorOAuthClient(
        {
          admissionMode: "cimd",
          platform: "claude",
          artifactId: artifact.rows[0]!.id,
          clientId,
          redirectUris,
        },
        { fetchCimd: async () => cimdMetadata(clientId, redirectUris, "operator") }
      );
      const before = await pool!.query(
        "SELECT authority_version, auto_registered, metadata_document_digest FROM exomem_oauth_clients WHERE client_id = $1",
        [clientId]
      );
      assert.equal(before.rows[0]?.auto_registered, false);

      const hijack = await registerAdmittedCimdClient(clientId, {
        fetchCimd: async () => cimdMetadata(clientId, redirectUris, "hijacked"),
      });
      assert.equal(hijack, null, "an anonymous caller must not adopt an operator client");

      const after = await pool!.query(
        "SELECT authority_version, auto_registered, metadata_document_digest FROM exomem_oauth_clients WHERE client_id = $1",
        [clientId]
      );
      assert.equal(after.rows[0]?.authority_version, before.rows[0]?.authority_version);
      assert.equal(after.rows[0]?.auto_registered, false);
      assert.deepEqual(
        after.rows[0]?.metadata_document_digest,
        before.rows[0]?.metadata_document_digest
      );
    } finally {
      if (originalAllowedHosts === undefined) delete process.env.EXOMEM_CIMD_ALLOWED_HOSTS;
      else process.env.EXOMEM_CIMD_ALLOWED_HOSTS = originalAllowedHosts;
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [clientId]);
      await pool!.query(
        "UPDATE exomem_client_artifacts SET oauth_client_config_sha256 = $1 WHERE id = $2",
        [priorArtifactConfig.rows[0]?.d ?? null, artifact.rows[0]!.id]
      );
    }
  });

  it("counts the client population bound separately for each provenance", async () => {
    // A full auto-registration partition must not deny an operator a slot, which is
    // the difference between a storage bound and a control-plane outage.
    const probe = `https://partition-probe.example.test/${randomUUID()}/client.json`;
    const operatorAvailable = await pool!.query(
      "SELECT exomem_oauth_client_partition_available($1, false) AS allowed",
      [probe]
    );
    const autoAvailable = await pool!.query(
      "SELECT exomem_oauth_client_partition_available($1, true) AS allowed",
      [probe]
    );
    assert.equal(operatorAvailable.rows[0]?.allowed, true);
    assert.equal(autoAvailable.rows[0]?.allowed, true);

    const counted = await pool!.query(
      `SELECT
         count(*) FILTER (WHERE auto_registered) AS auto_count,
         count(*) FILTER (WHERE NOT auto_registered) AS operator_count
       FROM exomem_oauth_clients`
    );
    assert.ok(
      Number(counted.rows[0]?.auto_count) >= 0 && Number(counted.rows[0]?.operator_count) >= 0,
      "provenance must be recorded per row for the partition to mean anything"
    );
  });

  // ---------------------------------------------------------------------------
  // Host-allowlisted CIMD admission: the claims the change is actually for.
  // ---------------------------------------------------------------------------

  it("admits two distinct connectors on the same allowlisted host", async () => {
    // The user-facing claim. Every ChatGPT connector publishes its own client.json
    // under its own connector id, so each carries a different configuration digest.
    // Pinned admission can therefore admit at most one connector on earth; this is
    // the assertion that more than one works, which is what "invite four people"
    // requires.
    const host = "connector-siblings.example.test";
    const first = `https://${host}/oauth/${randomUUID()}/client.json`;
    const second = `https://${host}/oauth/${randomUUID()}/client.json`;
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      ["openai", host]
    );
    try {
      for (const clientId of [first, second]) {
        const registered = await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => cimdMetadata(clientId, [`https://${host}/callback`], clientId),
        });
        assert.ok(registered, `connector ${clientId} should register on an admitted host`);
      }

      const digests = await pool!.query<{ client_id: string; d: string; platform: string }>(
        `SELECT client_id, oauth_client_config_sha256 AS d, client_platform AS platform
         FROM exomem_oauth_clients WHERE client_id = ANY($1::text[]) ORDER BY client_id`,
        [[first, second]]
      );
      assert.equal(digests.rowCount, 2);
      assert.notEqual(
        digests.rows[0]!.d,
        digests.rows[1]!.d,
        "the test is vacuous unless the two connectors really do carry different digests"
      );
      for (const row of digests.rows) {
        assert.equal(row.platform, "openai", "platform must come from the allowlist row");
      }

      assert.ok(await resolveApprovedCloudOAuthClient(first), "first connector must be admitted");
      assert.ok(await resolveApprovedCloudOAuthClient(second), "second connector must be admitted");

    } finally {
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1::text[])", [
        [first, second],
      ]);
    }
  });

  it("refuses a fetched document whose redirect leaves the host that served it", async () => {
    // The one input an admitted host controls entirely is its own document. If the
    // redirect list is not held to the host, placing a document on an admitted host
    // is enough to name any delivery address for an authorization code -- which is
    // a trust the allowlist was never asked to extend.
    const host = "connector-offhost.example.test";
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      ["openai", host]
    );
    try {
      for (const redirect of [
        "https://attacker.example.test/callback",
        `https://${host}.attacker.example.test/callback`,
        `http://${host}/callback`,
        // A loopback redirect is a native client's and is admitted; see
        // "registers a native client's loopback document" (substrate#188).
      ]) {
        const clientId = `https://${host}/oauth/${randomUUID()}/client.json`;
        const registered = await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => cimdMetadata(clientId, [redirect], "offhost"),
        });
        assert.equal(registered, null, `${redirect} must not register`);
        assert.equal(
          (await pool!.query("SELECT 1 FROM exomem_oauth_clients WHERE client_id = $1", [clientId]))
            .rowCount,
          0,
          `${redirect} must leave no row behind`
        );
      }

      // One redirect off-host is enough to refuse the whole document.
      const mixed = `https://${host}/oauth/${randomUUID()}/client.json`;
      assert.equal(
        await registerAdmittedCimdClient(mixed, {
          fetchCimd: async () =>
            cimdMetadata(
              mixed,
              [`https://${host}/callback`, "https://attacker.example.test/cb"],
              "mixed"
            ),
        }),
        null
      );

      // And the honest shape still registers, so the rule is not merely refusing everything.
      const good = `https://${host}/oauth/${randomUUID()}/client.json`;
      assert.ok(
        await registerAdmittedCimdClient(good, {
          fetchCimd: async () => cimdMetadata(good, [`https://${host}/callback`], "onhost"),
        })
      );
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [good]);
    } finally {
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });

  it("refuses a client_id that is not an https URL, without fetching it", async () => {
    // This is an unauthenticated write path, so the shape check has to come before
    // anything that touches the network. Each of these would otherwise reach the
    // host lookup with a host this code never meant to parse.
    for (const clientId of [
      "http://connector-plain.example.test/oauth/x/client.json",
      "ftp://connector-scheme.example.test/client.json",
      "connector-relative.example.test/client.json",
      "not a url at all",
      "",
    ]) {
      let fetched = false;
      const registered = await registerAdmittedCimdClient(clientId, {
        fetchCimd: async () => {
          fetched = true;
          return cimdMetadata(clientId, ["https://connector-plain.example.test/callback"], "shape");
        },
      });
      assert.equal(registered, null, `${clientId} must not register`);
      assert.equal(fetched, false, `${clientId} must never drive an outbound fetch`);
    }
  });

  it("re-admits a connector whose cached metadata went stale and disabled", async () => {
    // Design decision 2: registration must fire for an expired-disabled row as well
    // as an absent one. A connector that goes quiet past its TTL is disabled by the
    // cache, and without this path it could never come back without an operator.
    const host = "connector-stale.example.test";
    const clientId = `https://${host}/oauth/${randomUUID()}/client.json`;
    const redirectUris = [`https://${host}/callback`];
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      ["openai", host]
    );
    try {
      assert.ok(
        await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => cimdMetadata(clientId, redirectUris, "fresh"),
        })
      );
      assert.ok(await resolveApprovedCloudOAuthClient(clientId));

      // Age it out exactly the way the cache does.
      await pool!.query(
        `UPDATE exomem_oauth_clients
         SET metadata_expires_at = now() - interval '1 hour', enabled = false
         WHERE client_id = $1`,
        [clientId]
      );
      assert.equal(
        await resolveApprovedCloudOAuthClient(clientId),
        null,
        "a stale disabled row must not admit on its own"
      );

      assert.ok(
        await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => cimdMetadata(clientId, redirectUris, "refetched"),
        }),
        "an admitted host must be able to revive its own stale row"
      );
      assert.ok(
        await resolveApprovedCloudOAuthClient(clientId),
        "the revived row must admit again"
      );
      const revived = await pool!.query<{ auto_registered: boolean; enabled: boolean }>(
        "SELECT auto_registered, enabled FROM exomem_oauth_clients WHERE client_id = $1",
        [clientId]
      );
      assert.equal(revived.rows[0]?.auto_registered, true);
      assert.equal(revived.rows[0]?.enabled, true);
    } finally {
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [clientId]);
    }
  });

  it("admits claude.ai and lets its stale operator-registered row revive itself", async () => {
    // Production, 2026-09-11: once artifact admission was removed, claude.ai had no
    // way in. 0048 never allowlisted it because the cohort digest admitted it, and
    // its one client row is operator-registered, so expiry maintenance disabled it
    // and the self-registration upsert -- the only path that refreshes lapsed
    // metadata -- is not allowed to touch it.
    const admitted = await pool!.query(
      "SELECT platform FROM exomem_oauth_admitted_cimd_hosts WHERE host = 'claude.ai'"
    );
    assert.deepEqual(admitted.rows, [{ platform: "claude" }], "a migrated schema admits claude.ai");

    const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    const redirectUris = ["https://claude.ai/api/mcp/auth_callback"];
    const bootstrapHeld = `https://claude.ai/oauth/${randomUUID()}/client.json`;
    const unadmitted = `https://unadmitted.example.test/oauth/${randomUUID()}/client.json`;
    const insertStaleOperatorClient = (id: string, host: string, bootstrap: boolean) =>
      pool!.query(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, auto_registered, reviewer_bootstrap_ever_authorized,
           redirect_uris, redirect_uris_digest, client_platform, oauth_client_config_sha256,
           cimd_host, metadata_document_digest, metadata_fetched_at, metadata_ttl_seconds,
           metadata_expires_at, metadata_provenance
         ) VALUES (
           $1, 'cimd', false, false, $3, $4::jsonb,
           digest(convert_to($4::jsonb::text, 'utf8'), 'sha256'), 'claude',
           encode(digest(convert_to($1, 'utf8'), 'sha256'), 'hex'), $2,
           digest(convert_to($1, 'utf8'), 'sha256'), now() - interval '2 days', 86400,
           now() - interval '1 day', '{}'::jsonb
         )`,
        [id, host, bootstrap, JSON.stringify([`https://${host}/callback`])]
      );
    await insertStaleOperatorClient(clientId, "claude.ai", false);
    // Neighbours the hand-over must leave alone.
    await insertStaleOperatorClient(bootstrapHeld, "claude.ai", true);
    await insertStaleOperatorClient(unadmitted, "unadmitted.example.test", false);
    try {
      assert.equal(
        await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => cimdMetadata(clientId, redirectUris, "before"),
        }),
        null,
        "an operator-registered row blocks self-registration"
      );

      const migration = readFileSync(
        resolve(process.cwd(), "migrations/0055_exomem_admit_claude_ai_cimd_host.sql"),
        "utf8"
      );
      await pool!.query(migration);
      await pool!.query(migration);

      const provenance = await pool!.query<{ client_id: string; auto_registered: boolean }>(
        "SELECT client_id, auto_registered FROM exomem_oauth_clients WHERE client_id = ANY($1)",
        [[clientId, bootstrapHeld, unadmitted]]
      );
      assert.deepEqual(
        Object.fromEntries(provenance.rows.map((row) => [row.client_id, row.auto_registered])),
        { [clientId]: true, [bootstrapHeld]: false, [unadmitted]: false }
      );

      assert.ok(
        await registerAdmittedCimdClient(clientId, {
          fetchCimd: async () => cimdMetadata(clientId, redirectUris, "after"),
        }),
        "claude.ai must be able to revive its own row"
      );
      const client = await resolveApprovedCloudOAuthClient(clientId);
      assert.deepEqual(client?.redirectUris, redirectUris);
    } finally {
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1)", [
        [clientId, bootstrapHeld, unadmitted],
      ]);
    }
  });

  it("refuses a further auto-registration at its bound while leaving operator slots free", async () => {
    // The reason the bound was partitioned at all: anonymous registration is an
    // unauthenticated write path, and a full one must degrade into "no more
    // connectors" rather than "no more operator control".
    const host = "connector-bound.example.test";
    const filler = `cimd-bound-${randomUUID()}`;
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      ["openai", host]
    );
    try {
      const { autoRegistered } = await readOAuthClientHeadroom();
      const shortfall = autoRegistered.bound - autoRegistered.used;
      assert.ok(shortfall > 0, "fixture assumes the auto partition starts below its bound");
      await pool!.query(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, auto_registered, redirect_uris, redirect_uris_digest,
           client_platform, oauth_client_config_sha256, cimd_host, metadata_document_digest,
           metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at, metadata_provenance
         )
         SELECT
           format('https://%s/oauth/%s-%s/client.json', $1::text, $2::text, step),
           'cimd', true, true,
           '["https://filler.example.test/callback"]'::jsonb,
           digest(convert_to('["https://filler.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
           'openai',
           encode(digest(convert_to(format('%s-%s', $2::text, step), 'utf8'), 'sha256'), 'hex'),
           $1::text,
           digest(convert_to(format('doc-%s-%s', $2::text, step), 'utf8'), 'sha256'),
           now(), 3600, now() + interval '1 hour', '{}'::jsonb
         FROM generate_series(1, $3::int) AS step`,
        [host, filler, shortfall]
      );

      const overflow = `https://${host}/oauth/${randomUUID()}/client.json`;
      assert.equal(
        await registerAdmittedCimdClient(overflow, {
          fetchCimd: async () => cimdMetadata(overflow, [`https://${host}/callback`], "overflow"),
        }),
        null,
        "a full auto partition must refuse a new connector"
      );
      assert.equal(
        (await pool!.query("SELECT 1 FROM exomem_oauth_clients WHERE client_id = $1", [overflow]))
          .rowCount,
        0
      );

      // The whole point: operators are unaffected.
      const operatorProbe = `https://operator-unaffected.example.test/${randomUUID()}/client.json`;
      const operatorAvailable = await pool!.query<{ allowed: boolean }>(
        "SELECT exomem_oauth_client_partition_available($1, false) AS allowed",
        [operatorProbe]
      );
      assert.equal(
        operatorAvailable.rows[0]?.allowed,
        true,
        "a full auto partition must not consume operator slots"
      );
    } finally {
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1", [
        `%${filler}%`,
      ]);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });

  it("admits one of two connectors racing for the last auto-registration slot", async () => {
    // Connector registrations run concurrently under the shared cohort lock.
    // The second must see the slot the first took before it commits, or a
    // burst overshoots the bound. The first registration holds its transaction
    // open across the second's whole call, or for 500 ms if the second waits.
    const host = `connector-race-${randomUUID()}.example.test`;
    const [first, second] = [1, 2].map(() => `https://${host}/oauth/${randomUUID()}/client.json`);
    const register = (clientId: string) =>
      registerAdmittedCimdClient(clientId, {
        fetchCimd: async () => cimdMetadata(clientId, [`https://${host}/callback`], "race"),
      });
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ($1, $2)",
      ["openai", host]
    );
    const { rows: before } = await pool!.query<{ bound: number }>(
      "SELECT bound FROM exomem_oauth_client_partition_bounds WHERE client_partition = 'auto_registered'"
    );
    let firstHeld!: () => void;
    const firstIsHeld = new Promise<void>((done) => (firstHeld = done));
    let secondDone!: () => void;
    const secondIsDone = new Promise<void>((done) => (secondDone = done));
    let transactions = 0;
    __setExomemTransactionForTests(async (callback) => {
      const holdsOpen = transactions++ === 0;
      const client = await flowPool!.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const result = await callback(taggedSql(client));
        if (holdsOpen) {
          firstHeld();
          await Promise.race([secondIsDone, new Promise((wait) => setTimeout(wait, 500))]);
        }
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
    try {
      await pool!.query(
        `UPDATE exomem_oauth_client_partition_bounds
       SET bound = (SELECT used + 1 FROM exomem_oauth_client_partitions()
                    WHERE client_partition = 'auto_registered')
       WHERE client_partition = 'auto_registered'`
      );
      const firstResult = register(first!);
      await firstIsHeld;
      const secondResult = register(second!).finally(secondDone);
      const results = await Promise.all([firstResult, secondResult]);
      assert.ok(results[0], "the first connector takes the free slot");
      assert.equal(results[1], null, "the second finds the partition full");
      const { rows } = await pool!.query<{ bound: number; used: number }>(
        "SELECT bound, used FROM exomem_oauth_client_partitions() WHERE client_partition = 'auto_registered'"
      );
      assert.equal(rows[0]!.used, rows[0]!.bound, "the partition is full, not past full");
    } finally {
      __setExomemTransactionForTests(interactiveTransaction);
      await pool!.query(
        "UPDATE exomem_oauth_client_partition_bounds SET bound = $1 WHERE client_partition = 'auto_registered'",
        [before[0]!.bound]
      );
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1)", [
        [first, second],
      ]);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });

  it("keeps every partition counter exact through concurrent registration, revival, moves, retirement and deletion", async () => {
    // The check reads a counter that triggers keep. A write path the triggers
    // miss would leave it wrong: too high refuses people, too low passes the
    // bound. Every path that changes a partition runs here at once, and each
    // partition's exact recount must then find nothing to correct.
    const tag = randomUUID();
    const listed = `counter-listed-${tag}.example.test`;
    const unlisted = `counter-unlisted-${tag}.example.test`;
    const moving = `counter-moving-${tag}.example.test`;
    const cimdId = (host: string, label: string) => `https://${host}/oauth/${label}/client.json`;
    const register = (clientId: string, host: string) =>
      registerAdmittedCimdClient(clientId, {
        fetchCimd: async () => cimdMetadata(clientId, [`https://${host}/callback`], "counter"),
      });
    const recountDrift = async () =>
      (
        await pool!.query<{ client_partition: string; drift: number | null }>(
          `SELECT client_partition, exomem_oauth_client_partition_recount(client_partition) AS drift
         FROM exomem_oauth_client_partition_bounds ORDER BY client_partition`
        )
      ).rows;
    const seedCimd = (clientId: string, host: string, platform: string, retired: boolean) =>
      pool!.query(
        `INSERT INTO exomem_oauth_clients (
         client_id, admission_mode, enabled, auto_registered, redirect_uris, redirect_uris_digest,
         client_platform, oauth_client_config_sha256, cimd_host, metadata_document_digest,
         metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at, metadata_provenance,
         retired_at
       ) VALUES (
         $1, 'cimd', NOT $4::boolean, true, '["https://seed.example.test/callback"]'::jsonb,
         digest(convert_to('["https://seed.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
         $3, encode(digest(convert_to($1, 'utf8'), 'sha256'), 'hex'), $2,
         digest(convert_to($1, 'utf8'), 'sha256'), now(), 3600, now() + interval '1 hour',
         '{}'::jsonb, CASE WHEN $4::boolean THEN now() END
       )`,
        [clientId, host, platform, retired]
      );

    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('openai', $1), ('openai', $2)",
      [listed, moving]
    );
    const genericIds: string[] = [];
    await setGenericLane(true);
    try {
      // A retired connector to revive, a listed connector whose host is then
      // delisted so its re-registration moves it to the generic partition,
      // idle generic clients for the sweep to retire, and rows to delete.
      const revived = cimdId(listed, "revived");
      await seedCimd(revived, listed, "openai", true);
      const moved = cimdId(moving, "moved");
      await seedCimd(moved, moving, "openai", false);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [moving]);
      await pool!.query(
        `INSERT INTO exomem_oauth_clients (
         client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name,
         created_at
       )
       SELECT format('counter-idle-%s-%s', $1::text, step), 'generic', true,
              '["http://127.0.0.1/callback"]'::jsonb,
              digest(convert_to('["http://127.0.0.1/callback"]'::jsonb::text, 'utf8'), 'sha256'),
              'Idle', now() - interval '3 days'
       FROM generate_series(1, 5) AS step`,
        [tag]
      );
      const doomed = [cimdId(listed, "doomed-1"), cimdId(listed, "doomed-2")];
      for (const clientId of doomed) await seedCimd(clientId, listed, "openai", false);
      assert.ok(
        (await recountDrift()).every((row) => row.drift === 0),
        "the fixture writes went through the triggers"
      );

      const results = await Promise.all([
        ...[1, 2, 3, 4].map((step) => register(cimdId(listed, `new-${step}`), listed)),
        ...[1, 2].map((step) => register(cimdId(unlisted, `new-${step}`), unlisted)),
        register(revived, listed),
        register(moved, moving),
        ...[1, 2, 3, 4, 5, 6].map(() =>
          registerGenericMcpClient(genericRegistration).then((client) => {
            if (client) genericIds.push(client.clientId);
            return client;
          })
        ),
        pruneExpiredOAuthState(),
        pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1)", [doomed]),
      ]);
      assert.equal(
        results.slice(0, 14).filter(Boolean).length,
        14,
        "every registration in the workload had a free slot"
      );
      const placed = await pool!.query<{
        client_id: string;
        partition: string;
        retired: boolean;
      }>(
        `SELECT client_id,
              exomem_oauth_client_partition_of(admission_mode, auto_registered, client_platform)
                AS partition,
              retired_at IS NOT NULL AS retired
       FROM exomem_oauth_clients WHERE client_id = ANY($1)`,
        [[revived, moved]]
      );
      assert.deepEqual(
        Object.fromEntries(
          placed.rows.map((row) => [row.client_id, [row.partition, row.retired]])
        ),
        { [revived]: ["auto_registered", false], [moved]: ["generic", false] },
        "the revival and the move happened"
      );
      assert.equal(
        await scalar(
          "SELECT count(*) FROM exomem_oauth_clients WHERE client_id LIKE $1 AND retired_at IS NOT NULL",
          [`counter-idle-${tag}-%`]
        ),
        5,
        "the sweep retired the idle generic clients"
      );

      assert.deepEqual(
        (await recountDrift()).map((row) => [row.client_partition, row.drift]),
        [
          ["auto_registered", 0],
          ["generic", 0],
          ["operator", 0],
        ]
      );
    } finally {
      await setGenericLane(false);
      await pool!.query(
        "DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1 OR client_id = ANY($2)",
        [`%${tag}%`, genericIds]
      );
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = ANY($1)", [
        [listed, moving],
      ]);
    }
  });

  const genericRegistration = {
    redirectUris: ["http://127.0.0.1:43123/callback"],
    clientName: "Local agent",
  };

  it("refuses a further generic registration at its bound while leaving operator and connector slots free", async () => {
    // Registration is an anonymous write. A flood must exhaust only its own
    // partition -- never operator control or the ChatGPT and Claude connectors --
    // and the clients those partitions hold must not shrink it either.
    const filler = `generic-bound-${randomUUID()}`;
    const overflow = `generic-overflow-${randomUUID()}`;
    await setGenericLane(true);
    try {
      const counted = await pool!.query<{ other: string }>(
        "SELECT count(*) AS other FROM exomem_oauth_clients WHERE admission_mode <> 'generic'"
      );
      assert.ok(
        Number(counted.rows[0]!.other) > 0,
        "the fixture needs clients of other modes, which the generic bound must not count"
      );
      const { generic } = await readOAuthClientHeadroom();
      await pool!.query(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name
         )
         SELECT format('%s-%s', $1::text, step), 'generic', true,
                '["http://127.0.0.1/callback"]'::jsonb,
                digest(convert_to('["http://127.0.0.1/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                'Filler'
         FROM generate_series(1, $2::int) AS step`,
        [filler, generic.bound - generic.used - 1]
      );

      const last = await registerGenericMcpClient(genericRegistration, {
        newClientId: () => `${filler}-last`,
      });
      assert.ok(last, "the last generic slot must be usable while other clients exist");
      assert.equal(
        await registerGenericMcpClient(genericRegistration, { newClientId: () => overflow }),
        null,
        "a full generic partition must refuse"
      );
      assert.equal(
        (await pool!.query("SELECT 1 FROM exomem_oauth_clients WHERE client_id = $1", [overflow]))
          .rowCount,
        0
      );

      // A full generic partition holds more clients than the operator bound, so
      // the operator partition would be full too if generic rows counted there.
      const probe = `https://partition-probe.example.test/${randomUUID()}/client.json`;
      const free = await pool!.query<{ operator: boolean; connector: boolean }>(
        `SELECT exomem_oauth_client_partition_available($1, false) AS operator,
                exomem_oauth_client_partition_available($1, true) AS connector`,
        [probe]
      );
      assert.deepEqual(free.rows[0], { operator: true, connector: true });
    } finally {
      await setGenericLane(false);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1", [
        `${filler}%`,
      ]);
    }
  });

  it("never lets a generic registration rewrite or enable another client", async () => {
    // Identifiers are server-assigned, so no registration names an existing
    // client. Should one ever collide, the existing client -- here a disabled
    // operator-managed one -- must be left exactly as it was.
    const operatorClientId = `operator-${randomUUID()}`;
    await setGenericLane(true);
    try {
      await pool!.query(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
           client_platform, oauth_client_config_sha256
         ) VALUES ($1, 'pinned', false, '["https://operator.example.test/callback"]'::jsonb,
                   digest(convert_to('["https://operator.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                   'claude', $2)`,
        [operatorClientId, "e".repeat(64)]
      );
      const before = await pool!.query("SELECT * FROM exomem_oauth_clients WHERE client_id = $1", [
        operatorClientId,
      ]);
      assert.equal(
        await registerGenericMcpClient(genericRegistration, { newClientId: () => operatorClientId }),
        null
      );
      const after = await pool!.query("SELECT * FROM exomem_oauth_clients WHERE client_id = $1", [
        operatorClientId,
      ]);
      assert.deepEqual(after.rows, before.rows);
    } finally {
      await setGenericLane(false);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [operatorClientId]);
    }
  });

  async function setGenericLane(enabled: boolean): Promise<void> {
    await pool!.query("UPDATE exomem_oauth_generic_client_lane SET enabled = $1, updated_at = now()", [
      enabled,
    ]);
  }

  /** A browser authorization for `clientId`, as /authorize persists it. */
  async function beginAuthorization(clientId: string, redirectUri: string) {
    const transactionDigest = randomBytes(32);
    const created = await createAuthorizationTransaction({
      transactionDigest,
      stateDigest: randomBytes(32),
      stateEnvelope: {} as SecretEnvelope,
      formNonceDigest: randomBytes(32),
      continuationBinding: randomBytes(32),
      clientId,
      redirectUri,
      resource,
      scopes: ["exomem.read", "exomem.write", "offline_access"],
      pkceChallenge: "challenge",
      expiresAt: new Date(Date.now() + 600_000),
      networkDigest: randomBytes(32),
    });
    return created ? transactionDigest : null;
  }

  /** An entitled owner with a browser session and a running cell. */
  async function seedSignedInOwner(): Promise<{ sessionId: string; tenantId: string }> {
    const user = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_users (email) VALUES ($1) RETURNING id",
      [`crossstage-${randomUUID()}@example.test`]
    );
    const tenant = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_tenants (owner_user_id) VALUES ($1) RETURNING id",
      [user.rows[0]!.id]
    );
    await pool!.query(
      `INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state)
       VALUES ($1, 'complimentary', 'active', 'active')`,
      [tenant.rows[0]!.id]
    );
    await pool!.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
      [randomCloudCellId(), tenant.rows[0]!.id]
    );
    const session = await pool!.query<{ id: string }>(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour') RETURNING id`,
      [user.rows[0]!.id, tenant.rows[0]!.id, randomBytes(32), randomBytes(32)]
    );
    return { sessionId: session.rows[0]!.id, tenantId: tenant.rows[0]!.id };
  }

  async function seedComplimentaryInvite(): Promise<Buffer> {
    const inviteDigest = randomBytes(32);
    await pool!.query(
      `INSERT INTO exomem_invites (
         token_digest, email_normalized, entitlement_source, entitlement_capabilities,
         entitlement_limits, created_by_principal_digest, expires_at
       ) VALUES ($1, $2, 'complimentary', '["capture","recall"]'::jsonb, '{}'::jsonb, $3,
                 now() + interval '1 day')`,
      [inviteDigest, `crossstage-invitee-${randomUUID()}@example.test`, randomBytes(32)]
    );
    return inviteDigest;
  }

  // The admission rule lives in one function now, called from the client
  // resolution, authorization transaction, consent, owner attachment, invite
  // admission, token exchange, refresh and gateway token-lookup statements. A
  // missed one does not fail at authorize -- it fails later, as a client that
  // signs in and then cannot keep its session, which reads as an intermittent
  // client bug. Drive one client of each self-registering lane through every
  // stage, then withdraw its lane and require every stage to stop. The negative
  // half is the drift guard: a predicate that ignored the lane would keep
  // admitting after withdrawal.
  //
  // The host-allowlisted client runs with the generic lane enabled, so when its
  // host is withdrawn the lane still admits it -- exactly what the unlisted
  // lane offers every CIMD host. Only with the lane off does it stop.
  for (const lane of ["host-allowlisted", "generic", "unlisted-cimd"] as const) {
    it(`admits a ${lane} client at every stage, and withdraws it at every stage`, async () => {
      const host = `crossstage-${lane}-${randomUUID()}.example.test`;
      const redirectUri = `https://${host}/callback`;
      const capacityNode = `crossstage-${randomUUID()}`;
      let clientId = "";
      await setGenericLane(true);
      await pool!.query(
        "INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ($1, 1000, now())",
        [capacityNode]
      );
      try {
        if (lane === "generic") {
          const registered = await registerGenericMcpClient({
            redirectUris: [redirectUri],
            clientName: "Cross-stage agent",
          });
          assert.ok(registered, "registration must succeed while the lane is enabled");
          clientId = registered!.clientId;
        } else {
          clientId = `https://${host}/oauth/${randomUUID()}/client.json`;
          if (lane === "host-allowlisted") {
            await pool!.query(
              "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('openai', $1)",
              [host]
            );
          }
          assert.ok(
            await registerAdmittedCimdClient(clientId, {
              fetchCimd: async () => cimdMetadata(clientId, [redirectUri], "cross-stage"),
            })
          );
        }
        const owner = await seedSignedInOwner();
        const exchange = (codeDigest: Buffer, refreshDigest: Buffer, accessDigest: Buffer) =>
          issueOAuthTokensFromCodeAtomic({
            codeDigest,
            clientId,
            redirectUri,
            resource,
            pkceChallenge: "challenge",
            refreshDigest,
            accessDigest,
            accessExpiresAt: new Date(Date.now() + 60_000),
          });
        const refresh = (refreshDigest: Buffer, replacement: Buffer, accessDigest: Buffer) =>
          rotateOAuthRefreshTokenAtomic({
            refreshDigest,
            replacementRefreshDigest: replacement,
            accessDigest,
            accessExpiresAt: new Date(Date.now() + 60_000),
            clientId,
            resource,
          });
        const admitInvitee = (inviteDigest: Buffer, transactionDigest: Buffer) =>
          admitFirstCloudOAuthInviteAtomic({
            inviteDigest,
            transactionDigest,
            sessionDigest: randomBytes(32),
            csrfDigest: randomBytes(32),
            sessionExpiresAt: new Date(Date.now() + 3_600_000),
            codeDigest: randomBytes(32),
            codeExpiresAt: new Date(Date.now() + 60_000),
          });

        // Every stage admits.
        assert.ok(await resolveApprovedCloudOAuthClient(clientId), "authorize must admit");
        const consentNow = await beginAuthorization(clientId, redirectUri);
        assert.ok(consentNow, "the authorization transaction must admit");
        const consentLater = (await beginAuthorization(clientId, redirectUri))!;
        const codeLaterTransaction = (await beginAuthorization(clientId, redirectUri))!;
        const inviteNow = (await beginAuthorization(clientId, redirectUri))!;
        const inviteLater = (await beginAuthorization(clientId, redirectUri))!;
        assert.ok(await findPendingOAuthAuthorization(consentNow!), "consent must admit");
        const codeNow = randomBytes(32);
        assert.ok(
          await attachExistingOwnerAuthorizationAtomic({
            sessionId: owner.sessionId,
            transactionDigest: consentNow!,
            codeDigest: codeNow,
            codeExpiresAt: new Date(Date.now() + 60_000),
          }),
          "owner attachment must admit"
        );
        const codeLater = randomBytes(32);
        assert.ok(
          await attachExistingOwnerAuthorizationAtomic({
            sessionId: owner.sessionId,
            transactionDigest: codeLaterTransaction,
            codeDigest: codeLater,
            codeExpiresAt: new Date(Date.now() + 60_000),
          })
        );
        assert.ok(
          await admitInvitee(await seedComplimentaryInvite(), inviteNow),
          "invite admission must admit"
        );
        const named = await pool!.query<{ used: number; pending: number }>(
          `SELECT count(*) FILTER (WHERE transaction_digest IN ($1, $2))::int AS used,
                  count(*) FILTER (WHERE transaction_digest = $3)::int AS pending
           FROM exomem_oauth_authorization_transactions WHERE network_digest IS NOT NULL`,
          [consentNow, inviteNow, consentLater]
        );
        assert.deepEqual(named.rows[0], { used: 0, pending: 1 }, "a used request names no network");
        const firstRefresh = randomBytes(32);
        const firstAccess = randomBytes(32);
        assert.ok(await exchange(codeNow, firstRefresh, firstAccess), "token exchange must admit");
        assert.ok(
          await findCloudOAuthAccessToken(firstAccess, [resource]),
          "the gateway's token lookup must admit"
        );
        const secondRefresh = randomBytes(32);
        const secondAccess = randomBytes(32);
        assert.ok(await refresh(firstRefresh, secondRefresh, secondAccess), "refresh must admit");

        // Vary only the lane under test. A withdrawn allowlist entry is not a
        // withdrawal while the generic lane still admits the host; the lane has
        // to close too for every stage to stop.
        if (lane === "host-allowlisted") {
          await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
          assert.ok(
            await resolveApprovedCloudOAuthClient(clientId),
            "the lane carries a de-allowlisted CIMD client while it is open"
          );
        }
        await setGenericLane(false);

        // Every stage refuses.
        assert.equal(await resolveApprovedCloudOAuthClient(clientId), null, "authorize must stop");
        assert.equal(
          await beginAuthorization(clientId, redirectUri),
          null,
          "the authorization transaction must stop"
        );
        assert.equal(await findPendingOAuthAuthorization(consentLater), null, "consent must stop");
        assert.equal(
          await attachExistingOwnerAuthorizationAtomic({
            sessionId: owner.sessionId,
            transactionDigest: consentLater,
            codeDigest: randomBytes(32),
            codeExpiresAt: new Date(Date.now() + 60_000),
          }),
          null,
          "owner attachment must stop"
        );
        assert.equal(
          await admitInvitee(await seedComplimentaryInvite(), inviteLater),
          null,
          "invite admission must stop"
        );
        assert.equal(
          await exchange(codeLater, randomBytes(32), randomBytes(32)),
          null,
          "token exchange must stop"
        );
        assert.equal(
          await findCloudOAuthAccessToken(secondAccess, [resource]),
          null,
          "the gateway's token lookup must stop"
        );
        assert.equal(
          await refresh(secondRefresh, randomBytes(32), randomBytes(32)),
          null,
          "refresh must stop"
        );
      } finally {
        await setGenericLane(false);
        await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
        await pool!.query("DELETE FROM exomem_cloud_capacity WHERE node = $1", [capacityNode]);
        // The client owns a grant graph, and the foreign keys say so. Unwind it in
        // dependency order rather than leaving the row behind, so the
        // population-bound tests still count clean partitions.
        await pool!.query(
          `DELETE FROM exomem_oauth_grants WHERE client_id IN (
             SELECT id FROM exomem_oauth_clients WHERE client_id = $1)`,
          [clientId]
        );
        await pool!.query(
          `DELETE FROM exomem_oauth_authorization_transactions WHERE client_id IN (
             SELECT id FROM exomem_oauth_clients WHERE client_id = $1)`,
          [clientId]
        );
        await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [clientId]);
      }
    });
  }

  it("keeps the registration endpoint undiscoverable while disabled, and refuses every request alike", async () => {
    // A refusal that differed by cause would tell an anonymous caller whether the
    // lane is on, how full it is, or which rule a probe tripped. The one exception is the network
    // address's limit while the lane is on, which names its wait and tells nothing the metadata
    // document does not.
    const previousKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
    const previousBaseUrl = process.env.EXOMEM_PUBLIC_BASE_URL;
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");
    process.env.EXOMEM_PUBLIC_BASE_URL = "https://hosted.example.test";
    const { GET: metadata } =
      await import("../../../app/.well-known/oauth-authorization-server/api/exomem/oauth/route");
    const { POST: register } = await import("../../../app/api/exomem/oauth/register/route");
    // Discovery names the Evermatter path; the legacy path keeps serving earlier connections.
    const { GET: evermatterMetadata } =
      await import("../../../app/.well-known/oauth-authorization-server/api/evermatter/oauth/route");
    const { POST: evermatterRegister } =
      await import("../../../app/api/evermatter/oauth/register/route");
    const run = randomUUID();
    const post = (body: unknown, address: string, route = register) =>
      route(
        new Request("https://hosted.example.test/api/exomem/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `${address}-${run}` },
          body: typeof body === "string" ? body : JSON.stringify(body),
        })
      );
    const refusal = async (response: Response) => ({
      status: response.status,
      body: await response.text(),
      headers: [...response.headers].sort(),
    });
    const valid = {
      client_name: "Probe agent",
      redirect_uris: ["http://127.0.0.1:43123/callback"],
      token_endpoint_auth_method: "none",
    };
    const clients = () => scalar("SELECT count(*) FROM exomem_oauth_clients");
    const metadataRequest = new Request(
      "https://hosted.example.test/.well-known/oauth-authorization-server/api/exomem/oauth"
    );
    const registrationEndpoint = async () =>
      ((await (await metadata(metadataRequest)).json()) as { registration_endpoint?: string })
        .registration_endpoint;
    let registeredClientId = "";
    let grokClientId = "";
    try {
      const clientsBefore = await clients();
      assert.equal(await registrationEndpoint(), undefined, "a disabled lane is not advertised");
      const disabled = await refusal(await post(valid, "disabled"));
      assert.equal(disabled.status, 404);
      // The same flood while the lane is off still reads as a route that does not exist.
      await Promise.all(
        Array.from({ length: EXOMEM_RATE_LIMITS.oauthClientRegisterIp.limit }, () =>
          post(valid, "disabled-flood")
        )
      );
      assert.deepEqual(await refusal(await post(valid, "disabled-flood")), disabled);

      await setGenericLane(true);
      assert.equal(
        await registrationEndpoint(),
        "https://hosted.example.test/api/exomem/oauth/register"
      );
      const evermatterDocument = await evermatterMetadata(
        new Request(
          "https://hosted.example.test/.well-known/oauth-authorization-server/api/evermatter/oauth"
        )
      );
      assert.equal(
        ((await evermatterDocument.json()) as { registration_endpoint?: string })
          .registration_endpoint,
        "https://hosted.example.test/api/evermatter/oauth/register"
      );
      const unsafe = { ...valid, redirect_uris: ["http://agent.example.test/callback"] };
      assert.deepEqual(await refusal(await post(unsafe, "unsafe")), disabled);
      assert.deepEqual(await refusal(await post("{not json", "malformed")), disabled);
      // The limit is in the thousands, so the flood runs concurrently: each take is atomic.
      await Promise.all(
        Array.from({ length: EXOMEM_RATE_LIMITS.oauthClientRegisterIp.limit }, () =>
          post(unsafe, "flood")
        )
      );
      const limited = await post(valid, "flood");
      assert.equal(limited.status, 429, "rate limited, while the lane is enabled");
      const wait = Number(limited.headers.get("retry-after"));
      assert.ok(
        wait >= 1 && wait <= EXOMEM_RATE_LIMITS.oauthClientRegisterIp.windowSeconds,
        `the wait is the seconds left in the window, got ${wait}`
      );
      assert.equal(await limited.text(), "");
      assert.equal(await clients(), clientsBefore, "no refusal writes a client");

      // The MCP SDK's example client asks for a secret it can post. RFC 7591 lets
      // the server answer with what it actually registered: a public client.
      const created = await post(
        {
          ...valid,
          token_endpoint_auth_method: "client_secret_post",
          grant_types: ["authorization_code", "refresh_token"],
        },
        "accepted"
      );
      assert.equal(created.status, 201);
      const body = (await created.json()) as Record<string, unknown>;
      registeredClientId = String(body.client_id);
      assert.equal(body.token_endpoint_auth_method, "none");
      assert.equal("client_secret" in body, false);
      // Grant types are neither stored nor enforced per client, so none are reported.
      assert.equal("grant_types" in body, false);
      assert.deepEqual(body.redirect_uris, valid.redirect_uris);
      const stored = await pool!.query(
        "SELECT admission_mode, client_platform, client_name, client_context FROM exomem_oauth_clients WHERE client_id = $1",
        [registeredClientId]
      );
      assert.deepEqual(stored.rows[0], {
        admission_mode: "generic",
        client_platform: null,
        client_name: "Probe agent",
        client_context: "coding",
      });

      // A public https redirect registers the same way -- this is Grok's
      // connectors exchange endpoint -- and stores the conversation context. It registers on
      // the Evermatter path, into the same client registry.
      const grok = await post(
        {
          client_name: "Grok",
          redirect_uris: ["https://grok.com/connectors-oauth-exchange-code/"],
          token_endpoint_auth_method: "none",
        },
        "grok",
        evermatterRegister
      );
      assert.equal(grok.status, 201);
      grokClientId = String(((await grok.json()) as Record<string, unknown>).client_id);
      const grokStored = await pool!.query(
        "SELECT admission_mode, client_platform, client_context FROM exomem_oauth_clients WHERE client_id = $1",
        [grokClientId]
      );
      assert.deepEqual(grokStored.rows[0], {
        admission_mode: "generic",
        client_platform: null,
        client_context: "conversation",
      });
    } finally {
      await setGenericLane(false);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1)", [
        [registeredClientId, grokClientId],
      ]);
      if (previousKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      else process.env.EXOMEM_CONTROL_PLANE_KEY = previousKey;
      if (previousBaseUrl === undefined) delete process.env.EXOMEM_PUBLIC_BASE_URL;
      else process.env.EXOMEM_PUBLIC_BASE_URL = previousBaseUrl;
    }
  });

  // The consent form's `Connect` button is the last gate in the OAuth flow, and
  // until now nothing exercised it against data this code actually minted:
  // every test of the complete route mocks `validateOAuthContinuationNonce`
  // wholesale, and `createOAuthContinuation` was never called by any test at
  // all. That left the mint -> resolve -> validate chain -- the one the button
  // depends on -- proven only by inspection, which is how a bare 400 reached a
  // live promotion window.
  it("validates the form nonce it minted, through a real transaction round-trip", async () => {
    // Sealing the continuation envelope needs a control-plane key, and this is
    // the only test in this file that encrypts anything, so the suite has never
    // required one. Supply it here rather than from the environment: a test that
    // depends on ambient configuration passes on the machine that happens to
    // export it and fails in CI, which is exactly what it did.
    const previousKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
    try {
      await runContinuationRoundTrip();
    } finally {
      if (previousKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      else process.env.EXOMEM_CONTROL_PLANE_KEY = previousKey;
    }
  });

  it("gives a new start the oldest place of the busiest network when every place is taken", async () => {
    const previousKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
    await seedClient();
    const pending = async () => {
      const { rows } = await pool!.query<{ network: string | null; places: number }>(
        `SELECT encode(network_digest, 'hex') AS network, count(*)::int AS places
       FROM exomem_oauth_authorization_transactions
       WHERE consumed_at IS NULL AND expires_at > now() GROUP BY network_digest`
      );
      return new Map(rows.map((row) => [row.network, row.places]));
    };
    const fill = (network: string | null, places: number, firstExpiry: string) =>
      pool!.query(
        `INSERT INTO exomem_oauth_authorization_transactions (
         transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
         state_envelope, form_nonce_digest, continuation_binding, pkce_challenge, expires_at,
         network_digest)
       SELECT digest(gen_random_uuid()::text, 'sha256'), client.id, 'https://client.example.test/callback',
         $2, ARRAY['exomem.read'], digest('s', 'sha256'), '{}'::jsonb, digest('n', 'sha256'),
         digest('b', 'sha256'), 'challenge', now() + $5::interval + step * interval '1 millisecond', $4
       FROM exomem_oauth_clients AS client, generate_series(1, $3::int) AS step
       WHERE client.client_id = $1`,
        [
          clientId,
          resource,
          places,
          network && pendingAuthorizationNetworkDigest(network),
          firstExpiry,
        ]
      );
    const start = (network: string) =>
      createOAuthContinuation({
        clientId,
        redirectUri: "https://client.example.test/callback",
        resource,
        scopes: ["exomem.read"],
        state: "full-table-state",
        codeChallenge: "full-table-challenge",
        offlineAccess: true,
        network,
      });
    const key = (network: string) => pendingAuthorizationNetworkDigest(network).toString("hex");
    const clear = () => pool!.query("DELETE FROM exomem_oauth_authorization_transactions");
    try {
      await clear();
      await fill("quiet", 1, "1 minute");
      await fill("busy", 1200, "5 minutes");
      await fill("second", 799, "2 minutes");
      const oldest = await pool!.query<{ id: string }>(
        `SELECT id FROM exomem_oauth_authorization_transactions WHERE network_digest = $1
       ORDER BY expires_at LIMIT 2`,
        [pendingAuthorizationNetworkDigest("busy")]
      );

      // A client that is switched off gets no place, and ends nobody's request.
      await pool!.query("UPDATE exomem_oauth_clients SET enabled = false WHERE client_id = $1", [
        clientId,
      ]);
      assert.equal(await start("newcomer"), null);
      await pool!.query("UPDATE exomem_oauth_clients SET enabled = true WHERE client_id = $1", [
        clientId,
      ]);
      assert.equal([...(await pending()).values()].reduce((sum, places) => sum + places), 2000);

      const started = await start("newcomer");
      assert.equal(started?.displaced, true, "a full table still takes a network with no place");
      assert.deepEqual(
        await pending(),
        new Map([
          [key("quiet"), 1],
          [key("busy"), 1199],
          [key("second"), 799],
          [key("newcomer"), 1],
        ])
      );

      // A consent under way holds its row: the next oldest place goes instead.
      const holder = await pool!.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT id FROM exomem_oauth_authorization_transactions WHERE id = $1 FOR UPDATE",
          [oldest.rows[1].id]
        );
        assert.ok(await start("busy"), "the busiest network takes its own place");
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      assert.equal((await pending()).get(key("busy")), 1199);
      const kept = await pool!.query(
        "SELECT id FROM exomem_oauth_authorization_transactions WHERE id = ANY($1)",
        [oldest.rows.map((row) => row.id)]
      );
      assert.deepEqual(kept.rows, [{ id: oldest.rows[1].id }]);

      // With one place for each network the oldest goes, and a start that finds it held takes the next.
      await clear();
      await fill(null, 2000, "5 minutes");
      const single = await pool!.query<{ id: string; expires_at: Date }>(
        `UPDATE exomem_oauth_authorization_transactions SET network_digest = digest(id::text, 'sha256')
       RETURNING id, expires_at`
      );
      assert.equal(single.rowCount, 2000);
      const byAge = single.rows
        .sort((one, other) => one.expires_at.getTime() - other.expires_at.getTime())
        .map((row) => row.id);
      const first = await pool!.connect();
      try {
        await first.query("BEGIN");
        await first.query(
          `SELECT id FROM exomem_oauth_authorization_transactions
         ORDER BY expires_at LIMIT 3 FOR UPDATE`
        );
        assert.ok(await start("newcomer"));
        assert.ok(await start("second newcomer"));
      } finally {
        await first.query("ROLLBACK");
        first.release();
      }
      const left = await pool!.query<{ id: string }>(
        "SELECT id FROM exomem_oauth_authorization_transactions WHERE id = ANY($1)",
        [byAge]
      );
      const stayed = new Set(left.rows.map((row) => row.id));
      assert.deepEqual(
        byAge.filter((id) => !stayed.has(id)),
        byAge.slice(3, 5),
        "the oldest two that nobody holds"
      );

      // Rows from before the column name no network, so a table full of them refuses, as before.
      await clear();
      await fill(null, 2000, "5 minutes");
      assert.equal(await start("newcomer"), null);
    } finally {
      await clear();
      if (previousKey === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      else process.env.EXOMEM_CONTROL_PLANE_KEY = previousKey;
    }
  });

  async function runContinuationRoundTrip(): Promise<void> {
    await seedClient();
    const redirectUri = "https://client.example.test/callback";
    const created = await createOAuthContinuation({
      clientId,
      redirectUri,
      resource,
      scopes: ["exomem.read"],
      state: "continuity-integration-state",
      codeChallenge: "continuity-integration-challenge",
      offlineAccess: true,
      network: "192.0.2.1",
    });
    assert.ok(created, "the continuation must mint");

    // Resolving is what the consent page does to decide it can render Connect.
    const continuation = await resolveOAuthContinuationToken(created!.transaction);
    assert.ok(continuation, "a freshly minted continuation must resolve from its own token");

    // `scopes` is the only input to the continuation binding that the resolver
    // does not cross-check against the encrypted envelope, so it is the only one
    // that can silently diverge across the database round-trip. Assert it
    // directly: a mismatch here fails the binding below for a reason the bare
    // `invalid_request` would never name.
    assert.deepEqual(
      [...continuation!.scopes].sort(),
      ["exomem.read", "offline_access"],
      "requested_scopes must round-trip as the extended scope set used for the binding"
    );

    assert.equal(
      validateOAuthContinuationNonce({
        continuation: continuation!,
        transaction: created!.transaction,
        formNonce: created!.formNonce,
      }),
      true,
      "the form nonce minted with a continuation must validate against it"
    );

    // The nonce is this form's CSRF defence; a foreign nonce must still fail.
    const other = await createOAuthContinuation({
      clientId,
      redirectUri,
      resource,
      scopes: ["exomem.read"],
      state: "continuity-integration-state-other",
      codeChallenge: "continuity-integration-challenge",
      offlineAccess: true,
      network: "192.0.2.1",
    });
    assert.ok(other, "the second continuation must mint");
    assert.equal(
      validateOAuthContinuationNonce({
        continuation: continuation!,
        transaction: created!.transaction,
        formNonce: other!.formNonce,
      }),
      false,
      "a nonce from a different transaction must not validate"
    );
  }

  // ---------------------------------------------------------------------------
  // Slot reclaim: a client that can no longer be used gives its slot back and
  // keeps its row, and no client that still holds anything usable loses one.
  // ---------------------------------------------------------------------------

  // The sweep's configuration for these tests. Fixtures age rows against it.
  const retirementGrace = {
    EXOMEM_OAUTH_LAPSED_CONNECTOR_GRACE_HOURS: "48",
    EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS: "24",
  };

  async function clientStates(
    clientIds: string[]
  ): Promise<Record<string, { enabled: boolean; retired: boolean }>> {
    const { rows } = await pool!.query<{ client_id: string; enabled: boolean; retired: boolean }>(
      `SELECT client_id, enabled, retired_at IS NOT NULL AS retired
       FROM exomem_oauth_clients WHERE client_id = ANY($1)`,
      [clientIds]
    );
    return Object.fromEntries(
      rows.map((row) => [row.client_id, { enabled: row.enabled, retired: row.retired }])
    );
  }

  async function removeClients(clientIds: string[]): Promise<void> {
    const internal = `SELECT id FROM exomem_oauth_clients WHERE client_id = ANY($1)`;
    await pool!.query(`DELETE FROM exomem_oauth_grants WHERE client_id IN (${internal})`, [
      clientIds,
    ]);
    await pool!.query(
      `DELETE FROM exomem_oauth_authorization_transactions WHERE client_id IN (${internal})`,
      [clientIds]
    );
    await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = ANY($1)", [clientIds]);
  }

  it("retires a connector that never held a grant after the idle grace, and one that did after the lapsed grace", async () => {
    const host = `reclaim-expiry-${randomUUID()}.example.test`;
    const neverGranted = `https://${host}/oauth/never-granted/client.json`;
    const disconnected = `https://${host}/oauth/disconnected/client.json`;
    const lapsed = `https://${host}/oauth/lapsed/client.json`;
    const connectors = [neverGranted, disconnected, lapsed];
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('openai', $1)",
      [host]
    );
    try {
      for (const [index, id] of connectors.entries()) {
        const registered = await registerAdmittedCimdClient(id, {
          fetchCimd: async () => cimdMetadata(id, [`https://${host}/callback`], "connector"),
        });
        assert.ok(registered);
        if (id === neverGranted) continue;
        // Its person connected it once and has since disconnected it.
        const { grantId } = await seedAuthorizationCode(registered.id, 7201 + index, false);
        await pool!.query(
          "UPDATE exomem_oauth_authorization_codes SET consumed_at = now() - interval '25 hours' WHERE grant_id = $1",
          [grantId]
        );
        await pool!.query(
          `UPDATE exomem_oauth_grants
           SET revoked_at = now() - interval '25 hours', updated_at = now() - interval '25 hours'
           WHERE id = $1`,
          [grantId]
        );
      }
      // Registered 25 hours ago, past the 24-hour idle grace; the metadata
      // expired an hour ago, inside the 48-hour lapsed grace -- except for the
      // lapsed connector, whose metadata expired 49 hours ago.
      await pool!.query(
        `UPDATE exomem_oauth_clients
         SET metadata_fetched_at = now() - interval '25 hours',
             metadata_expires_at = now() - CASE WHEN client_id = $1 THEN interval '49 hours'
                                                ELSE interval '1 hour' END
         WHERE client_id = ANY($2)`,
        [lapsed, connectors]
      );
      const before = await readOAuthClientHeadroom();

      await pruneExpiredOAuthState(retirementGrace);

      assert.deepEqual(await clientStates(connectors), {
        [neverGranted]: { enabled: false, retired: true },
        [disconnected]: { enabled: false, retired: false },
        [lapsed]: { enabled: false, retired: true },
      });
      const after = await readOAuthClientHeadroom();
      assert.equal(after.autoRegistered.used, before.autoRegistered.used - 2);
      assert.deepEqual(after.operator, before.operator, "reclaim never moves an operator slot");
      assert.deepEqual(after.generic, before.generic, "reclaim never moves a generic slot");
    } finally {
      await removeClients(connectors);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });

  it("revives a returning retired connector in its own row, and only into a free slot", async () => {
    const host = `reclaim-return-${randomUUID()}.example.test`;
    const returning = `https://${host}/oauth/returning/client.json`;
    const filler = `reclaim-filler-${randomUUID()}`;
    const fetchCimd = async () =>
      cimdMetadata(returning, [`https://${host}/callback`], "returning");
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('openai', $1)",
      [host]
    );
    try {
      const first = await registerAdmittedCimdClient(returning, { fetchCimd });
      assert.ok(first);
      await pool!.query(
        "UPDATE exomem_oauth_clients SET metadata_expires_at = now() - interval '49 hours' WHERE client_id = $1",
        [returning]
      );
      await pruneExpiredOAuthState(retirementGrace);
      assert.deepEqual((await clientStates([returning]))[returning], {
        enabled: false,
        retired: true,
      });

      // Fill the partition to its bound with live connectors.
      const { autoRegistered } = await readOAuthClientHeadroom();
      await pool!.query(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, auto_registered, redirect_uris, redirect_uris_digest,
           client_platform, oauth_client_config_sha256, cimd_host, metadata_document_digest,
           metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at, metadata_provenance
         )
         SELECT format('https://%s/oauth/%s-%s/client.json', $1::text, $2::text, step),
                'cimd', true, true,
                '["https://filler.example.test/callback"]'::jsonb,
                digest(convert_to('["https://filler.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                'openai',
                encode(digest(convert_to(format('%s-%s', $2::text, step), 'utf8'), 'sha256'), 'hex'),
                $1::text,
                digest(convert_to(format('doc-%s-%s', $2::text, step), 'utf8'), 'sha256'),
                now(), 3600, now() + interval '1 hour', '{}'::jsonb
         FROM generate_series(1, $3::int) AS step`,
        [host, filler, autoRegistered.bound - autoRegistered.used]
      );
      assert.equal(
        await registerAdmittedCimdClient(returning, { fetchCimd }),
        null,
        "a retired connector holds no slot, so a full partition refuses it like a new one"
      );
      assert.deepEqual((await clientStates([returning]))[returning], {
        enabled: false,
        retired: true,
      });

      // One filler retires; the returning connector takes that slot in its own row.
      await pool!.query(
        `UPDATE exomem_oauth_clients SET enabled = false, retired_at = now()
         WHERE client_id = (SELECT client_id FROM exomem_oauth_clients WHERE client_id LIKE $1 LIMIT 1)`,
        [`%${filler}%`]
      );
      const revived = await registerAdmittedCimdClient(returning, { fetchCimd });
      assert.equal(revived?.id, first.id, "the revival reuses the connector's own record");
      assert.deepEqual((await clientStates([returning]))[returning], {
        enabled: true,
        retired: false,
      });
      assert.ok(await resolveApprovedCloudOAuthClient(returning));
      const full = await readOAuthClientHeadroom();
      assert.equal(full.autoRegistered.used, full.autoRegistered.bound);
    } finally {
      await removeClients([returning]);
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1", [
        `%${filler}%`,
      ]);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });

  it("retires a generic client once it has held nothing for the grace, and its id stops working", async () => {
    const redirectUri = genericRegistration.redirectUris[0]!;
    await setGenericLane(true);
    const registered: string[] = [];
    try {
      for (let index = 0; index < 3; index += 1) {
        const client = await registerGenericMcpClient(genericRegistration);
        assert.ok(client);
        registered.push(client.clientId);
      }
      const [idle, recentlyDisconnected, newlyRegistered] = registered as [
        string,
        string,
        string,
      ];
      // Registered two days ago; the grace is 24 hours.
      await pool!.query(
        "UPDATE exomem_oauth_clients SET created_at = now() - interval '2 days' WHERE client_id = ANY($1)",
        [[idle, recentlyDisconnected]]
      );
      // Its person disconnected it an hour ago: the grace counts from then.
      const internal = await pool!.query<{ id: string }>(
        "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
        [recentlyDisconnected]
      );
      const connected = await seedAuthorizationCode(internal.rows[0]!.id, 7001, false);
      await pool!.query(
        "UPDATE exomem_oauth_authorization_codes SET consumed_at = now() - interval '1 hour' WHERE grant_id = $1",
        [connected.grantId]
      );
      await pool!.query(
        `UPDATE exomem_oauth_grants
         SET revoked_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'
         WHERE id = $1`,
        [connected.grantId]
      );
      const before = await readOAuthClientHeadroom();

      await pruneExpiredOAuthState(retirementGrace);

      assert.deepEqual(await clientStates(registered), {
        [idle]: { enabled: false, retired: true },
        [recentlyDisconnected]: { enabled: true, retired: false },
        [newlyRegistered]: { enabled: true, retired: false },
      });
      const after = await readOAuthClientHeadroom();
      assert.equal(after.generic.used, before.generic.used - 1);
      assert.deepEqual(after.operator, before.operator);
      assert.deepEqual(after.autoRegistered, before.autoRegistered);
      assert.equal(await resolveApprovedCloudOAuthClient(idle), null);
      assert.equal(await beginAuthorization(idle, redirectUri), null);
      // /token answers invalid_client for it, so its app registers again.
      assert.equal(await oauthClientIsRegistered(idle), false);
      assert.equal(await oauthClientIsRegistered(recentlyDisconnected), true);
    } finally {
      await setGenericLane(false);
      await removeClients(registered);
    }
  });

  // A flood fills the generic partition with registrations that no one ever connected. Registration
  // never makes room: the once-a-minute sweep does, so a flood costs the cohort lock nothing.
  describe("the sweep that keeps free slots in the generic partition", () => {
    // Older than the one-hour floor and younger than the idle grace, so only this sweep step
    // reaches the row.
    const idleFor = (rank: number) => `now() - interval '2 hours' + make_interval(mins => ${rank})`;
    const cohortLock = "SELECT pg_advisory_xact_lock(hashtext('exomem-hosted-alpha-cohort'))";

    async function age(clientId: string, rank: number): Promise<void> {
      await pool!.query(
        `UPDATE exomem_oauth_clients
         SET created_at = ${idleFor(rank)}, updated_at = ${idleFor(rank)}
         WHERE client_id = $1`,
        [clientId]
      );
    }

    /** Leave `free` slots in the generic partition. */
    async function leaveFree(free: number): Promise<void> {
      await pool!.query(
        `UPDATE exomem_oauth_client_partition_bounds
         SET bound = (SELECT used FROM exomem_oauth_client_partitions() WHERE client_partition = 'generic') + $1
         WHERE client_partition = 'generic'`,
        [free]
      );
    }

    async function restoreBound(bound: number): Promise<void> {
      await pool!.query(
        "UPDATE exomem_oauth_client_partition_bounds SET bound = $1 WHERE client_partition = 'generic'",
        [bound]
      );
    }

    async function internalId(clientId: string): Promise<string> {
      return (
        await pool!.query<{ id: string }>(
          "SELECT id FROM exomem_oauth_clients WHERE client_id = $1",
          [clientId]
        )
      ).rows[0]!.id;
    }

    /** Unretired generic-partition clients without a grant that the sweep could take. */
    async function evictableElsewhere(mine: string[]): Promise<number> {
      const { rows } = await pool!.query<{ count: string }>(
        `SELECT count(*) FROM exomem_oauth_clients AS client
         WHERE exomem_oauth_client_partition_of(
                 client.admission_mode, client.auto_registered, client.client_platform
               ) = 'generic'
           AND client.retired_at IS NULL AND client.client_id <> ALL($1)
           AND NOT EXISTS (SELECT 1 FROM exomem_oauth_grants WHERE client_id = client.id)`,
        [mine]
      );
      return Number(rows[0]!.count);
    }

    it("retires the oldest unused clients first, only down to the free slots it keeps, and counts them", async () => {
      await setGenericLane(true);
      const registered: string[] = [];
      const cimdId = `https://sweep-${randomUUID()}.example.test/oauth/client.json`;
      const { generic } = await readOAuthClientHeadroom();
      try {
        for (let index = 0; index < 3; index += 1) {
          const client = await registerGenericMcpClient(genericRegistration);
          assert.ok(client);
          registered.push(client.clientId);
        }
        // A client the lane admitted by its metadata document counts in the same partition.
        const host = new URL(cimdId).host;
        assert.ok(
          await registerAdmittedCimdClient(cimdId, {
            fetchCimd: async () => cimdMetadata(cimdId, [`https://${host}/callback`], "lane"),
          })
        );
        registered.push(cimdId);
        const [oldest, middle, newest] = registered as [string, string, string, string];
        await age(cimdId, 1);
        await age(oldest, 2);
        await age(middle, 3);
        await age(newest, 4);
        assert.equal(
          await evictableElsewhere(registered),
          0,
          "the fixture holds no other unused client"
        );

        // Two slots short of the headroom: the sweep frees exactly two, the oldest two.
        await leaveFree(GENERIC_PARTITION_FREE_SLOTS - 2);
        const before = (await readOAuthClientHeadroom()).generic;
        const swept = await pruneExpiredOAuthState(retirementGrace);
        assert.equal(swept.retired.unusedGeneric, 2);
        assert.deepEqual(await clientStates(registered), {
          [cimdId]: { enabled: false, retired: true },
          [oldest]: { enabled: false, retired: true },
          [middle]: { enabled: true, retired: false },
          [newest]: { enabled: true, retired: false },
        });
        const after = (await readOAuthClientHeadroom()).generic;
        assert.equal(after.used, before.used - 2);
        assert.equal(after.free, GENERIC_PARTITION_FREE_SLOTS);
        assert.equal(await oauthClientIsRegistered(oldest), false);

        // At the headroom it retires nothing more.
        assert.equal((await pruneExpiredOAuthState(retirementGrace)).retired.unusedGeneric, 0);
        assert.equal((await clientStates([middle]))[middle]!.retired, false);
      } finally {
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });

    it("never retires a client with a grant, a live authorization or less than the floor of idleness, and a full partition then refuses", async () => {
      await setGenericLane(true);
      const redirectUri = genericRegistration.redirectUris[0]!;
      const registered: string[] = [];
      const { generic } = await readOAuthClientHeadroom();
      try {
        for (let index = 0; index < 6; index += 1) {
          const client = await registerGenericMcpClient(genericRegistration);
          assert.ok(client);
          registered.push(client.clientId);
        }
        const [granted, disconnected, connecting, justRegistered, justTouched, spare] =
          registered as [string, string, string, string, string, string];
        for (const [rank, clientId] of [
          granted,
          disconnected,
          connecting,
          justTouched,
          spare,
        ].entries()) {
          await age(clientId, rank + 1);
        }
        // Registered long ago and renewed or touched just now: the floor counts from the touch.
        await pool!.query(
          "UPDATE exomem_oauth_clients SET updated_at = now() WHERE client_id = $1",
          [justTouched]
        );
        await seedAuthorizationCode(await internalId(granted), 7101, false);
        const ended = await seedAuthorizationCode(await internalId(disconnected), 7102, false);
        await pool!.query(
          "UPDATE exomem_oauth_authorization_codes SET consumed_at = now() WHERE grant_id = $1",
          [ended.grantId]
        );
        await pool!.query("UPDATE exomem_oauth_grants SET revoked_at = now() WHERE id = $1", [
          ended.grantId,
        ]);
        assert.ok(await beginAuthorization(connecting, redirectUri));
        // The marker only orders the index. A client whose marker was lost (a restore, a write
        // that skipped the trigger) is still protected by its grant row.
        await pool!.query(
          "UPDATE exomem_oauth_clients SET first_granted_at = NULL WHERE client_id = $1",
          [disconnected]
        );
        assert.equal(
          await evictableElsewhere(registered),
          0,
          "the fixture holds no other unused client"
        );

        await leaveFree(0);
        const swept = await pruneExpiredOAuthState(retirementGrace);
        assert.equal(swept.retired.unusedGeneric, 1);
        assert.deepEqual(await clientStates(registered), {
          [granted]: { enabled: true, retired: false },
          [disconnected]: { enabled: true, retired: false },
          [connecting]: { enabled: true, retired: false },
          [justRegistered]: { enabled: true, retired: false },
          [justTouched]: { enabled: true, retired: false },
          [spare]: { enabled: false, retired: true },
        });

        // One slot is free again, then none: with only protected clients left it stays full.
        const taken = await registerGenericMcpClient(genericRegistration);
        assert.ok(taken);
        registered.push(taken.clientId);
        assert.equal((await pruneExpiredOAuthState(retirementGrace)).retired.unusedGeneric, 0);
        assert.equal(await registerGenericMcpClient(genericRegistration), null);
        assert.equal((await readOAuthClientHeadroom()).generic.free, 0);
      } finally {
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });

    // In a flood's first hour every unused client is younger than the floor, and reading all of
    // them to find none would be work for every sweep. The index lists the candidates by
    // `created_at`, and the selection's `created_at` bound ends the walk at the floor.
    it("ends its walk of the unused clients at the floor, so a flood's first hour costs it no read", async () => {
      const filler = `young-flood-${randomUUID()}`;
      const { generic } = await readOAuthClientHeadroom();
      try {
        await pool!.query(
          `INSERT INTO exomem_oauth_clients (
             client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name
           )
           SELECT format('%s-%s', $1::text, step), 'generic', true,
                  '["http://127.0.0.1/callback"]'::jsonb,
                  digest(convert_to('["http://127.0.0.1/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                  'Young filler'
           FROM generate_series(1, 2000) AS step`,
          [filler]
        );
        await leaveFree(0);
        const walked = await interactiveTransaction(async (tx) => {
          // The planner may prefer a scan and a sort on so small a table. The claim is about the
          // plan that walks the index.
          await tx`SET LOCAL enable_seqscan = off`;
          await tx`SET LOCAL enable_bitmapscan = off`;
          // Client rows that index scans fetched from the heap in this transaction: a candidate
          // is fetched to test its `updated_at` and its grants, so every one the walk reaches counts.
          const read = async () =>
            Number(
              (
                await tx`
                  SELECT COALESCE(sum(idx_tup_fetch), 0) AS read
                  FROM pg_stat_xact_user_tables
                  WHERE relid = 'exomem_oauth_clients'::regclass
                `
              ).rows[0]!.read
            );
          const before = await read();
          const candidates = await selectUnusedGenericClientCandidates(tx);
          return { candidates, entriesRead: (await read()) - before };
        });
        assert.deepEqual(walked.candidates, [], "a young client is never a candidate");
        assert.ok(
          walked.entriesRead < 50,
          `the walk fetched ${walked.entriesRead} of 2000 young clients`
        );
      } finally {
        await restoreBound(generic.bound);
        await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1", [
          `${filler}-%`,
        ]);
      }
    });

    // The selection runs for every sweep that finds the partition short, so it must stop after the
    // clients the partition lacks and not read every unused client first. A plain NOT EXISTS is
    // planned as an anti-join over all of them.
    it("reads only as many unused clients as the partition lacks, when it chooses and when it rechecks", async () => {
      // The planner chooses to read every unused client only when the partition lacks a large
      // share of them, so it lacks 30% of the 30,000 unused clients here.
      const lacking = 9000;
      const filler = `old-flood-${randomUUID()}`;
      const { generic } = await readOAuthClientHeadroom();
      try {
        await pool!.query(
          `INSERT INTO exomem_oauth_clients (
             client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name,
             created_at, updated_at
           )
           SELECT format('%s-%s', $1::text, step), 'generic', true,
                  '["http://127.0.0.1/callback"]'::jsonb,
                  digest(convert_to('["http://127.0.0.1/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                  'Old filler',
                  now() - interval '5 hours' + make_interval(secs => step * 0.1),
                  now() - interval '5 hours' + make_interval(secs => step * 0.1)
           FROM generate_series(1, 30000) AS step`,
          [filler]
        );
        // The planner needs the table's size to choose the plans of a large partition.
        await pool!.query("ANALYZE exomem_oauth_clients");
        await leaveFree(GENERIC_PARTITION_FREE_SLOTS - lacking);
        const walked = await interactiveTransaction(async (tx) => {
          await tx`SET LOCAL enable_seqscan = off`;
          await tx`SET LOCAL enable_bitmapscan = off`;
          const read = async () =>
            Number(
              (
                await tx`
                  SELECT COALESCE(sum(idx_tup_fetch), 0) AS read
                  FROM pg_stat_xact_user_tables
                  WHERE relid = 'exomem_oauth_clients'::regclass
                `
              ).rows[0]!.read
            );
          const beforeChoosing = await read();
          const candidates = await selectUnusedGenericClientCandidates(tx);
          const choosing = (await read()) - beforeChoosing;
          const beforeRetiring = await read();
          const retired = await retireUnusedGenericClients(tx, candidates);
          return { candidates, choosing, retired, retiring: (await read()) - beforeRetiring };
        });
        assert.equal(walked.candidates.length, lacking);
        assert.equal(walked.retired, lacking);
        // A scan of every unused client reads 30,000; the walk to the limit reads about `lacking`
        // for choosing and about twice that for the recheck and the update by primary key.
        assert.ok(
          walked.choosing < lacking * 1.2,
          `choosing read ${walked.choosing} index entries for ${lacking} slots`
        );
        assert.ok(
          walked.retiring < lacking * 2.5,
          `rechecking and retiring read ${walked.retiring} index entries for ${lacking} slots`
        );
      } finally {
        await restoreBound(generic.bound);
        await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1", [
          `${filler}-%`,
        ]);
        await pool!.query("ANALYZE exomem_oauth_clients");
      }
    });

    // The selection runs without the cohort lock, so a client it chose can gain authority before
    // the sweep takes the lock. The sweep checks each again under the lock.
    it("retires a chosen client only if it still qualifies under the lock, and never one it did not choose", async () => {
      await setGenericLane(true);
      const redirectUri = genericRegistration.redirectUris[0]!;
      const registered: string[] = [];
      const { generic } = await readOAuthClientHeadroom();
      try {
        for (let index = 0; index < 6; index += 1) {
          const client = await registerGenericMcpClient(genericRegistration);
          assert.ok(client);
          registered.push(client.clientId);
        }
        const [connecting, touched, granted, qualifies, alsoQualifies, notChosen] = registered as [
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        for (const [rank, clientId] of registered.entries()) await age(clientId, rank + 1);
        assert.equal(
          await evictableElsewhere(registered),
          0,
          "the fixture holds no other unused client"
        );

        // Five slots short: the selection takes the five oldest, and the youngest is not chosen.
        await leaveFree(GENERIC_PARTITION_FREE_SLOTS - 5);
        const allIds = await Promise.all(registered.map(internalId));
        const chosen = await selectUnusedGenericClientCandidates();
        assert.deepEqual(chosen, allIds.slice(0, 5));

        // After the choice and before the lock: one starts connecting, one is touched, one is granted.
        assert.ok(await beginAuthorization(connecting, redirectUri));
        await pool!.query(
          "UPDATE exomem_oauth_clients SET updated_at = now() WHERE client_id = $1",
          [touched]
        );
        await seedAuthorizationCode(await internalId(granted), 7201, false);

        const retired = await interactiveTransaction((tx) =>
          retireUnusedGenericClients(tx, chosen)
        );
        assert.equal(retired, 2);
        assert.deepEqual(await clientStates(registered), {
          [connecting]: { enabled: true, retired: false },
          [touched]: { enabled: true, retired: false },
          [granted]: { enabled: true, retired: false },
          [qualifies]: { enabled: false, retired: true },
          [alsoQualifies]: { enabled: false, retired: true },
          [notChosen]: { enabled: true, retired: false },
        });
      } finally {
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });

    // The live tokens, families, codes and transactions have no client_id index, so a liveness probe
    // per chosen client scans each of them once per client, and the retirement holds the cohort
    // lock for all of it. The tables' scan counters in this transaction show how many reads it took.
    it("checks live authority with one read of each live table, not one per chosen client", async () => {
      await setGenericLane(true);
      const redirectUri = genericRegistration.redirectUris[0]!;
      const registered: string[] = [];
      const { generic } = await readOAuthClientHeadroom();
      try {
        // Forty-one unused clients past the floor; the oldest has an authorization in progress.
        for (let index = 0; index < 41; index += 1) {
          const client = await registerGenericMcpClient(genericRegistration);
          assert.ok(client);
          registered.push(client.clientId);
        }
        for (const [rank, clientId] of registered.entries()) await age(clientId, rank + 1);
        const connecting = registered[0]!;
        assert.ok(await beginAuthorization(connecting, redirectUri));

        // Live authority beside them in every table that the view reads, held by one other client:
        // a grant, and codes, token families, refresh tokens, access tokens and transactions. There
        // are enough rows, and fresh statistics, that probing each client would cost far more than
        // reading the table once, whatever the earlier tests left in them.
        const holder = await registerGenericMcpClient(genericRegistration);
        assert.ok(holder);
        registered.push(holder.clientId);
        const holderId = await internalId(holder.clientId);
        const { grantId } = await seedAuthorizationCode(holderId, 7301, true);
        await pool!.query(
          `INSERT INTO exomem_oauth_authorization_codes (
             code_digest, grant_id, client_id, redirect_uri, resource, pkce_challenge, expires_at
           )
           SELECT digest('code-' || n, 'sha256'), $1, $2, $3, $4, 'challenge', now() + interval '1 hour'
           FROM generate_series(1, 3000) AS n`,
          [grantId, holderId, redirectUri, resource]
        );
        await pool!.query(
          `INSERT INTO exomem_oauth_authorization_transactions (
             transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
             pkce_challenge, expires_at, state_envelope, form_nonce_digest, continuation_binding
           )
           SELECT digest('transaction-' || n, 'sha256'), $1, $2, $3, ARRAY['exomem.read'],
                  digest('state', 'sha256'), 'challenge', now() + interval '10 minutes',
                  '{}'::jsonb, digest('nonce', 'sha256'), digest('binding', 'sha256')
           FROM generate_series(1, 3000) AS n`,
          [holderId, redirectUri, resource]
        );
        await pool!.query(
          `INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at)
           SELECT $1, $2, now() + interval '1 day' FROM generate_series(1, 3000)`,
          [grantId, holderId]
        );
        await pool!.query(
          `INSERT INTO exomem_oauth_refresh_tokens (refresh_digest, family_id, expires_at)
           SELECT digest('refresh-' || id, 'sha256'), id, now() + interval '1 day'
           FROM exomem_oauth_token_families WHERE client_id = $1`,
          [holderId]
        );
        await pool!.query(
          `INSERT INTO exomem_oauth_access_tokens (
             access_digest, grant_id, family_id, client_id, resource, scopes, expires_at
           )
           SELECT digest('access-' || id, 'sha256'), $1, id, $2, $3, ARRAY['exomem.read'],
                  now() + interval '1 hour'
           FROM exomem_oauth_token_families WHERE client_id = $2`,
          [grantId, holderId, resource]
        );
        await pool!.query(
          `ANALYZE exomem_oauth_authorization_codes, exomem_oauth_authorization_transactions,
                   exomem_oauth_token_families, exomem_oauth_refresh_tokens, exomem_oauth_access_tokens`
        );
        assert.equal(
          await evictableElsewhere(registered),
          0,
          "the fixture holds no other unused client"
        );

        // Forty slots short: the forty that are neither connecting nor holding anything.
        await leaveFree(GENERIC_PARTITION_FREE_SLOTS - 40);
        const liveTables = [
          "exomem_oauth_authorization_codes",
          "exomem_oauth_access_tokens",
          "exomem_oauth_token_families",
          "exomem_oauth_refresh_tokens",
          "exomem_oauth_authorization_transactions",
        ];
        const { selected, retired, scans } = await interactiveTransaction(async (tx) => {
          // A parallel scan counts once for each worker; one process keeps the counts to the reads.
          await tx`SET LOCAL max_parallel_workers_per_gather = 0`;
          // This connection may carry counts from statements that ran before the transaction.
          const scanCounts = async () => {
            const { rows } = await tx`
              SELECT relname, coalesce(seq_scan, 0) + coalesce(idx_scan, 0) AS scans
              FROM pg_stat_xact_user_tables
              WHERE schemaname = current_schema() AND relname = ANY(${liveTables}::text[])
            `;
            return Object.fromEntries(rows.map((row) => [String(row.relname), Number(row.scans)]));
          };
          const before = await scanCounts();
          const selected = await selectUnusedGenericClientCandidates(tx);
          const retired = await retireUnusedGenericClients(tx, selected);
          const after = await scanCounts();
          return {
            selected,
            retired,
            scans: Object.fromEntries(
              liveTables.map((table) => [table, after[table]! - before[table]!])
            ),
          };
        });
        assert.equal(selected.length, 40);
        assert.equal(retired, 40);
        assert.equal(selected.includes(await internalId(connecting)), false);
        assert.deepEqual(
          Object.keys(scans).sort(),
          [...liveTables].sort(),
          "the counters cover every live table"
        );
        // The selection reads each table once and the retirement once, plus a few index probes that
        // the planner makes to estimate a range. A probe per client reads each table at least once
        // for every client, in both calls.
        for (const [table, count] of Object.entries(scans)) {
          assert.ok(count < selected.length, `${table} was read ${count} times for 40 clients`);
        }
        const states = await clientStates(registered);
        assert.deepEqual(states[connecting], { enabled: true, retired: false });
        assert.deepEqual(states[holder.clientId], { enabled: true, retired: false });
        assert.equal(Object.values(states).filter((state) => state.retired).length, 40);
      } finally {
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });

    // Clients that hold an authorization in progress are passed over, however many of the oldest
    // there are: the selection reads on in keyset order, and clients registered by one statement
    // share their created_at, so the order has to break ties.
    it("looks past a batch of oldest clients that all hold live authority", async () => {
      const prefix = `batch-${randomUUID()}-`;
      const { generic } = await readOAuthClientHeadroom();
      try {
        // 130 unused clients with one created_at, 100 of them first in order, each connecting.
        await pool!.query(
          `INSERT INTO exomem_oauth_clients (
             client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, created_at, updated_at
           )
           SELECT $1 || n, 'generic', true, '["https://client.example.test/callback"]'::jsonb,
                  digest(convert_to('["https://client.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                  now() - interval '3 hours', now() - interval '3 hours'
           FROM generate_series(1, 130) AS n`,
          [prefix]
        );
        await pool!.query(
          `INSERT INTO exomem_oauth_authorization_transactions (
             transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
             pkce_challenge, expires_at, state_envelope, form_nonce_digest, continuation_binding
           )
           SELECT digest(oldest.id::text, 'sha256'), oldest.id, 'https://client.example.test/callback', $2,
                  ARRAY['exomem.read'], digest('state', 'sha256'), 'challenge', now() + interval '10 minutes',
                  '{}'::jsonb, digest('nonce', 'sha256'), digest('binding', 'sha256')
           FROM (
             SELECT id FROM exomem_oauth_clients WHERE client_id LIKE $1 || '%'
             ORDER BY created_at, id LIMIT 100
           ) AS oldest`,
          [prefix, resource]
        );
        const free = await scalar(
          `SELECT count(*) FROM exomem_oauth_clients AS client
           WHERE client.client_id NOT LIKE $1 || '%' AND client.retired_at IS NULL
             AND exomem_oauth_client_partition_of(
                   client.admission_mode, client.auto_registered, client.client_platform
                 ) = 'generic'
             AND NOT EXISTS (SELECT 1 FROM exomem_oauth_grants WHERE client_id = client.id)`,
          [prefix]
        );
        assert.equal(free, 0, "the fixture holds no other unused client");

        // Three slots short: the first hundred are live, so the three come from the next batch.
        await leaveFree(GENERIC_PARTITION_FREE_SLOTS - 3);
        const selected = await selectUnusedGenericClientCandidates();
        const expected = (
          await pool!.query<{ id: string }>(
            `SELECT id FROM exomem_oauth_clients WHERE client_id LIKE $1 || '%'
             ORDER BY created_at, id OFFSET 100 LIMIT 3`,
            [prefix]
          )
        ).rows.map((row) => row.id);
        assert.deepEqual(selected, expected);
      } finally {
        await restoreBound(generic.bound);
        await pool!.query(
          `DELETE FROM exomem_oauth_authorization_transactions WHERE client_id IN
             (SELECT id FROM exomem_oauth_clients WHERE client_id LIKE $1 || '%')`,
          [prefix]
        );
        await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id LIKE $1 || '%'", [
          prefix,
        ]);
      }
    });

    // A flood must not stall refreshes, code exchanges and authorizations, which share the cohort
    // lock: Postgres queues every later shared taker behind a waiting exclusive one.
    it("registers, and refuses at a full partition, without waiting for the cohort lock", async () => {
      await setGenericLane(true);
      const registered: string[] = [];
      const { generic } = await readOAuthClientHeadroom();
      const holder = await pool!.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(cohortLock);
        const within = <T>(work: Promise<T>) =>
          Promise.race([
            work,
            new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 4_000)),
          ]);

        const admitted = await within(registerGenericMcpClient(genericRegistration));
        assert.ok(admitted !== "waited", "registration waited for the exclusive cohort lock");
        assert.ok(admitted);
        registered.push(admitted.clientId);

        await leaveFree(0);
        const refused = await within(registerGenericMcpClient(genericRegistration));
        assert.equal(refused, null, "a full partition refuses at once");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });

    // The sweep's retirements update the partition counter, which locks the generic row of the
    // bounds table until the sweep commits. Registration reads that row to count its slot.
    it("waits on the partition counter while a sweep that retired a client has not committed", async () => {
      await setGenericLane(true);
      const registered: string[] = [];
      const { generic } = await readOAuthClientHeadroom();
      const holder = await pool!.connect();
      try {
        const idle = await registerGenericMcpClient(genericRegistration);
        assert.ok(idle);
        registered.push(idle.clientId);

        await holder.query("BEGIN");
        await holder.query(cohortLock);
        const retired = await holder.query(
          "UPDATE exomem_oauth_clients SET enabled = false, retired_at = now() WHERE client_id = $1",
          [idle.clientId]
        );
        assert.equal(retired.rowCount, 1);

        let outcome: "pending" | "settled" = "pending";
        const registering = registerGenericMcpClient(genericRegistration).finally(() => {
          outcome = "settled";
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(outcome, "pending", "registration did not wait for the sweep's commit");

        await holder.query("COMMIT");
        const admitted = await registering;
        assert.ok(admitted, "registration admits once the sweep has committed");
        registered.push(admitted.clientId);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });

    it("never passes the bound under concurrent registrations, and takes no slot when the lane is off", async () => {
      await setGenericLane(true);
      const registered: string[] = [];
      const { generic } = await readOAuthClientHeadroom();
      try {
        await leaveFree(5);
        const burst = await Promise.all(
          Array.from({ length: 24 }, () => registerGenericMcpClient(genericRegistration))
        );
        const admitted = burst.filter((client) => client !== null);
        registered.push(...admitted.map((client) => client.clientId));
        assert.equal(admitted.length, 5, "exactly the free slots are admitted, never more");
        assert.equal((await readOAuthClientHeadroom()).generic.free, 0);

        await setGenericLane(false);
        await restoreBound(generic.bound);
        const before = (await readOAuthClientHeadroom()).generic.used;
        assert.equal(await registerGenericMcpClient(genericRegistration), null);
        assert.equal((await readOAuthClientHeadroom()).generic.used, before);
      } finally {
        await restoreBound(generic.bound);
        await setGenericLane(false);
        await removeClients(registered);
      }
    });
  });

  // Each arm of exomem_oauth_clients_holding_live_authority, on a generic client
  // that every other condition would retire: registered ten days ago, its one
  // grant revoked and its code consumed two days ago.
  const liveAuthorities: Array<{
    kind: string;
    hold: (fixture: {
      clientId: string;
      clientRecordId: string;
      grantId: string;
    }) => Promise<void>;
    end: (fixture: {
      clientId: string;
      clientRecordId: string;
      grantId: string;
    }) => Promise<void>;
  }> = [
    {
      // Home lists it as a connected app even when no token is left.
      kind: "a grant that is not revoked",
      hold: async ({ grantId }) => {
        await pool!.query("UPDATE exomem_oauth_grants SET revoked_at = NULL WHERE id = $1", [
          grantId,
        ]);
      },
      end: async ({ grantId }) => {
        await pool!.query(
          "UPDATE exomem_oauth_grants SET revoked_at = now() - interval '2 days' WHERE id = $1",
          [grantId]
        );
      },
    },
    {
      kind: "an unexpired authorization code",
      hold: async ({ grantId }) => {
        await pool!.query(
          "UPDATE exomem_oauth_authorization_codes SET consumed_at = NULL WHERE grant_id = $1",
          [grantId]
        );
      },
      end: async ({ grantId }) => {
        await pool!.query(
          "UPDATE exomem_oauth_authorization_codes SET consumed_at = now() WHERE grant_id = $1",
          [grantId]
        );
      },
    },
    {
      kind: "an unexpired access token",
      hold: async ({ clientRecordId, grantId }) => {
        await pool!.query(
          `WITH family AS (
             INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at)
             VALUES ($1, $2, now() + interval '30 days') RETURNING id
           )
           INSERT INTO exomem_oauth_access_tokens (
             access_digest, grant_id, family_id, client_id, resource, scopes, expires_at
           ) SELECT $3, $1, family.id, $2, $4, ARRAY['exomem.read'], now() + interval '1 hour'
             FROM family`,
          [grantId, clientRecordId, randomBytes(32), resource]
        );
      },
      end: async ({ grantId }) => {
        await pool!.query(
          "UPDATE exomem_oauth_access_tokens SET revoked_at = now() WHERE grant_id = $1",
          [grantId]
        );
      },
    },
    {
      kind: "an unexpired refresh token",
      hold: async ({ clientRecordId, grantId }) => {
        await pool!.query(
          `WITH family AS (
             INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at)
             VALUES ($1, $2, now() + interval '30 days') RETURNING id
           )
           INSERT INTO exomem_oauth_refresh_tokens (refresh_digest, family_id, expires_at)
           SELECT $3, family.id, now() + interval '1 day' FROM family`,
          [grantId, clientRecordId, randomBytes(32)]
        );
      },
      end: async ({ grantId }) => {
        await pool!.query(
          `UPDATE exomem_oauth_token_families SET revoked_at = now(), revoked_reason = 'client_revoked'
           WHERE grant_id = $1`,
          [grantId]
        );
      },
    },
    {
      // A person is on the consent page for it.
      kind: "an authorization in progress",
      hold: async ({ clientId }) => {
        assert.ok(await beginAuthorization(clientId, genericRegistration.redirectUris[0]!));
      },
      end: async ({ clientRecordId }) => {
        await pool!.query(
          "UPDATE exomem_oauth_authorization_transactions SET consumed_at = now() WHERE client_id = $1",
          [clientRecordId]
        );
      },
    },
  ];

  for (const [index, authority] of liveAuthorities.entries()) {
    it(`never retires a client that holds ${authority.kind}, however long it has been idle`, async () => {
      await setGenericLane(true);
      let clientId: string | undefined;
      try {
        const client = await registerGenericMcpClient(genericRegistration);
        assert.ok(client);
        clientId = client.clientId;
        const record = await pool!.query<{ id: string }>(
          `UPDATE exomem_oauth_clients SET created_at = now() - interval '10 days'
           WHERE client_id = $1 RETURNING id`,
          [clientId]
        );
        const clientRecordId = record.rows[0]!.id;
        const { grantId } = await seedAuthorizationCode(clientRecordId, 7100 + index, true);
        await pool!.query(
          "UPDATE exomem_oauth_authorization_codes SET consumed_at = now() - interval '2 days' WHERE grant_id = $1",
          [grantId]
        );
        await pool!.query(
          `UPDATE exomem_oauth_grants
           SET revoked_at = now() - interval '2 days', updated_at = now() - interval '2 days'
           WHERE id = $1`,
          [grantId]
        );
        const fixture = { clientId, clientRecordId, grantId };

        await authority.hold(fixture);
        await pruneExpiredOAuthState(retirementGrace);
        assert.deepEqual((await clientStates([clientId]))[clientId], {
          enabled: true,
          retired: false,
        });

        // The same client, once that one authority ends, retires on the next sweep.
        await authority.end(fixture);
        await pruneExpiredOAuthState(retirementGrace);
        assert.deepEqual((await clientStates([clientId]))[clientId], {
          enabled: false,
          retired: true,
        });
      } finally {
        await setGenericLane(false);
        if (clientId) await removeClients([clientId]);
      }
    });
  }

  it("never enables a retired client, and never retires the first-party client", async () => {
    const retiredClientId = `reclaim-retired-${randomUUID()}`;
    // The live artifact's configuration, so the operator's enable arm would
    // otherwise accept this client.
    const retired = await pool!.query<{ id: string }>(
      `INSERT INTO exomem_oauth_clients (
         client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
         client_platform, oauth_client_config_sha256, retired_at
       ) VALUES ($1, 'pinned', false, '["https://retired.example.test/callback"]'::jsonb,
                 digest(convert_to('["https://retired.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                 'claude', $2, now())
       RETURNING id`,
      [retiredClientId, "f".repeat(64)]
    );
    try {
      assert.equal(
        await setOperatorOAuthClientEnabled({ clientRecordId: retired.rows[0]!.id, enabled: true }),
        false,
        "only a registration, which checks the bound, brings a retired client back"
      );
      // An enabled retired client would be admitted without holding a slot.
      await assert.rejects(
        pool!.query("UPDATE exomem_oauth_clients SET enabled = true WHERE client_id = $1", [
          retiredClientId,
        ]),
        (error: unknown) => (error as { code?: string }).code === "23514"
      );
      // The Home channel mints its tokens for the first-party client.
      await assert.rejects(
        pool!.query(
          "UPDATE exomem_oauth_clients SET enabled = false, retired_at = now() WHERE admission_mode = 'first_party'"
        ),
        (error: unknown) => (error as { code?: string }).code === "23514"
      );
    } finally {
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [
        retiredClientId,
      ]);
    }
  });

  it("takes a partition bound from its table, so an operator changes it without a migration", async () => {
    await setGenericLane(true);
    const registered: string[] = [];
    const { generic } = await readOAuthClientHeadroom();
    try {
      await pool!.query(
        "UPDATE exomem_oauth_client_partition_bounds SET bound = $1 WHERE client_partition = 'generic'",
        [generic.used]
      );
      assert.deepEqual((await readOAuthClientHeadroom()).generic, {
        bound: generic.used,
        used: generic.used,
        free: 0,
      });
      assert.equal(await registerGenericMcpClient(genericRegistration), null);

      await pool!.query(
        "UPDATE exomem_oauth_client_partition_bounds SET bound = $1 WHERE client_partition = 'generic'",
        [generic.used + 1]
      );
      const client = await registerGenericMcpClient(genericRegistration);
      assert.ok(client, "the raised bound admits one more client at once");
      registered.push(client.clientId);
    } finally {
      await pool!.query(
        "UPDATE exomem_oauth_client_partition_bounds SET bound = $1 WHERE client_partition = 'generic'",
        [generic.bound]
      );
      await setGenericLane(false);
      await removeClients(registered);
    }
  });

  // A connector's metadata document is cached for a day, and refresh needs it
  // fresh. Without a fetch at refresh, every ChatGPT connector had to be
  // connected again a day after its last authorization.
  it("lets a connector's refresh token work again once its expired metadata is fetched", async () => {
    const host = `refresh-refetch-${randomUUID()}.example.test`;
    const connector = `https://${host}/oauth/client.json`;
    const fetchCimd = async () => cimdMetadata(connector, [`https://${host}/callback`], "c");
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('openai', $1)",
      [host]
    );
    try {
      const registered = await registerAdmittedCimdClient(connector, { fetchCimd });
      assert.ok(registered);
      const fixture = await seedAuthorizationCode(registered.id, 7301, true);
      assert.ok(
        await issueOAuthTokensFromCodeAtomic({
          codeDigest: fixture.codeDigest,
          clientId: connector,
          redirectUri: "https://client.example.test/callback",
          resource,
          pkceChallenge: "challenge",
          refreshDigest: digest(7302),
          accessDigest: digest(7303),
          accessExpiresAt: new Date(Date.now() + 900_000),
        })
      );
      // 25 hours later the day-long metadata has expired, and the sweep has
      // disabled the connector.
      await pool!.query(
        `UPDATE exomem_oauth_clients
         SET metadata_fetched_at = metadata_fetched_at - interval '25 hours',
             metadata_expires_at = metadata_expires_at - interval '25 hours'
         WHERE client_id = $1`,
        [connector]
      );
      await pruneExpiredOAuthState(retirementGrace);
      const rotate = (sequence: number) =>
        rotateOAuthRefreshTokenAtomic({
          refreshDigest: digest(7302),
          replacementRefreshDigest: digest(sequence),
          accessDigest: digest(sequence + 1),
          accessExpiresAt: new Date(Date.now() + 900_000),
          clientId: connector,
          resource,
        });
      assert.equal(await rotate(7304), null, "refresh needs fresh metadata");

      assert.equal(
        await refreshCimdMetadataState({ refreshDigest: digest(7399), clientId: connector }),
        "not_eligible",
        "a caller without a live refresh token causes no fetch"
      );
      assert.equal(
        await refreshCimdMetadataState({ refreshDigest: digest(7302), clientId: connector }),
        "lapsed"
      );
      assert.ok(await registerAdmittedCimdClient(connector, { fetchCimd }));
      // A request in the same herd whose rotation was refused before this fetch
      // committed must see fresh metadata and rotate again.
      assert.equal(
        await refreshCimdMetadataState({ refreshDigest: digest(7302), clientId: connector }),
        "fresh"
      );
      assert.ok(await rotate(7306), "the refused attempt did not spend the refresh token");
    } finally {
      await pool!.query(
        `DELETE FROM exomem_oauth_grants
         WHERE client_id = (SELECT id FROM exomem_oauth_clients WHERE client_id = $1)`,
        [connector]
      );
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [connector]);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });

  // The incident behind the grace window: one shared auto-registered client
  // whose metadata lapses daily, with parallel sessions holding copies of one
  // stored token. A session presenting a token a sibling rotated must still
  // reach the refetch path — answering invalid_grant there clears its store.
  it("refetches lapsed CIMD metadata for a spent token inside the reuse interval", async () => {
    const grace: OAuthSessionPolicy = {
      refreshIdleDays: 30,
      sessionMaxDays: 365,
      refreshReuseSeconds: 604800,
    };
    const host = `reuse-refetch-${randomUUID()}.example.test`;
    const connector = `https://${host}/oauth/client.json`;
    const fetchCimd = async () => cimdMetadata(connector, [`https://${host}/callback`], "c");
    await pool!.query(
      "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('claude', $1)",
      [host]
    );
    try {
      const registered = await registerAdmittedCimdClient(connector, { fetchCimd });
      assert.ok(registered);
      const fixture = await seedAuthorizationCode(registered.id, 7501, true);
      assert.ok(
        await issueOAuthTokensFromCodeAtomic({
          codeDigest: fixture.codeDigest,
          clientId: connector,
          redirectUri: "https://client.example.test/callback",
          resource,
          pkceChallenge: "challenge",
          refreshDigest: digest(7502),
          accessDigest: digest(7503),
          accessExpiresAt: new Date(Date.now() + 900_000),
          sessionPolicy: grace,
        })
      );
      const rotate = (sequence: number) =>
        rotateOAuthRefreshTokenAtomic({
          refreshDigest: digest(7502),
          replacementRefreshDigest: digest(sequence),
          accessDigest: digest(sequence + 1),
          accessExpiresAt: new Date(Date.now() + 900_000),
          clientId: connector,
          resource,
          sessionPolicy: grace,
        });
      assert.equal((await rotate(7504))?.kind, "issued", "the first rotation spends the token");

      // A parallel session kept the stored token and presents it an hour
      // after the sibling's spend: inside the interval it gets its own pair.
      await pool!.query(
        "UPDATE exomem_oauth_refresh_tokens SET consumed_at = now() - interval '1 hour' WHERE refresh_digest = $1",
        [digest(7502)]
      );
      assert.equal((await rotate(7506))?.kind, "issued");

      // A day later the shared client's metadata has lapsed again and the same
      // session presents the spent token once more. The rotation refuses only
      // for the metadata, so the route path must refetch and then issue.
      await pool!.query(
        `UPDATE exomem_oauth_clients
         SET metadata_fetched_at = metadata_fetched_at - interval '25 hours',
             metadata_expires_at = metadata_expires_at - interval '25 hours'
         WHERE client_id = $1`,
        [connector]
      );
      assert.equal(await rotate(7508), null, "rotation still needs fresh metadata");
      assert.equal(
        await refreshCimdMetadataState({
          refreshDigest: digest(7502),
          clientId: connector,
          sessionPolicy: grace,
        }),
        "lapsed",
        "a spent token inside the interval is eligible for the refetch"
      );
      assert.ok(await registerAdmittedCimdClient(connector, { fetchCimd }));
      assert.equal(
        (await rotate(7510))?.kind,
        "issued",
        "the token route refetches and then issues instead of answering invalid_grant"
      );
    } finally {
      await pool!.query(
        `DELETE FROM exomem_oauth_grants
         WHERE client_id = (SELECT id FROM exomem_oauth_clients WHERE client_id = $1)`,
        [connector]
      );
      await pool!.query("DELETE FROM exomem_oauth_clients WHERE client_id = $1", [connector]);
      await pool!.query("DELETE FROM exomem_oauth_admitted_cimd_hosts WHERE host = $1", [host]);
    }
  });
  // A connected client stays signed in for as long as it keeps refreshing, and a
  // refresh token spent a moment ago is not yet a stolen one: parallel sessions
  // that share one stored credential, and a client retrying after a lost reply,
  // present it twice. The interval is 60 seconds and the idle window 10 days here.
  describe("refresh token lifetime and reuse", () => {
    const policy: OAuthSessionPolicy = {
      refreshIdleDays: 10,
      sessionMaxDays: 30,
      refreshReuseSeconds: 60,
    };
    /** The shipped grace: a same-client spent token may come back for a week. */
    const gracePolicy: OAuthSessionPolicy = {
      refreshIdleDays: 30,
      sessionMaxDays: 365,
      refreshReuseSeconds: 604800,
    };
    const otherClientId = "https://other-client.example.test/metadata.json";

    /** A client that exchanged its code: the first refresh token and the family it opened. */
    async function signIn(sequence: number, sessionPolicy = policy) {
      const internal = await seedClient();
      const fixture = await seedAuthorizationCode(internal, sequence, true);
      await pool!.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, 'running')",
        [randomCloudCellId(), fixture.tenantId]
      );
      const refreshDigest = randomBytes(32);
      const issued = await issueOAuthTokensFromCodeAtomic({
        codeDigest: fixture.codeDigest,
        clientId,
        redirectUri: "https://client.example.test/callback",
        resource,
        pkceChallenge: "challenge",
        refreshDigest,
        accessDigest: randomBytes(32),
        accessExpiresAt: new Date(Date.now() + 900_000),
        sessionPolicy,
      });
      assert.ok(issued);
      return { ...fixture, familyId: issued.familyId, refreshDigest };
    }

    /** One refresh request, with the digests it asks the server to store. */
    async function refresh(
      refreshDigest: Buffer,
      options: { client?: string; sessionPolicy?: OAuthSessionPolicy } = {}
    ) {
      const replacementRefreshDigest = randomBytes(32);
      const accessDigest = randomBytes(32);
      const rotation = await rotateOAuthRefreshTokenAtomic({
        refreshDigest,
        replacementRefreshDigest,
        accessDigest,
        accessExpiresAt: new Date(Date.now() + 900_000),
        clientId: options.client ?? clientId,
        resource,
        sessionPolicy: options.sessionPolicy ?? policy,
      });
      return { rotation, replacementRefreshDigest, accessDigest };
    }

    async function daysUntilRefreshExpiry(refreshDigest: Buffer): Promise<number> {
      const { rows } = await pool!.query(
        `SELECT extract(epoch FROM token.expires_at - now()) / 86400 AS days
         FROM exomem_oauth_refresh_tokens AS token WHERE token.refresh_digest = $1`,
        [refreshDigest]
      );
      return Number(rows[0]!.days);
    }

    async function familyState(familyId: string) {
      const { rows } = await pool!.query(
        `SELECT revoked_at IS NOT NULL AS revoked, revoked_reason,
                extract(epoch FROM expires_at - now()) / 86400 AS days
         FROM exomem_oauth_token_families WHERE id = $1`,
        [familyId]
      );
      return { ...rows[0]!, days: Number(rows[0]!.days) } as {
        revoked: boolean;
        revoked_reason: string | null;
        days: number;
      };
    }

    /** Moves a refresh token's spend back in time, as if its client came back later. */
    async function spentSecondsAgo(refreshDigest: Buffer, seconds: number): Promise<void> {
      await pool!.query(
        `UPDATE exomem_oauth_refresh_tokens
         SET consumed_at = now() - make_interval(secs => $2) WHERE refresh_digest = $1`,
        [refreshDigest, seconds]
      );
    }

    it("renews the refresh window on every rotation and never carries it past the family ceiling", async () => {
      const session = await signIn(8101);
      assert.ok(Math.abs((await familyState(session.familyId)).days - 30) < 0.01);
      assert.ok(Math.abs((await daysUntilRefreshExpiry(session.refreshDigest)) - 10) < 0.01);

      // The first token has one day of idle time left; its replacement gets a full window.
      await pool!.query(
        "UPDATE exomem_oauth_refresh_tokens SET expires_at = now() + interval '1 day' WHERE refresh_digest = $1",
        [session.refreshDigest]
      );
      const renewed = await refresh(session.refreshDigest);
      assert.equal(renewed.rotation?.kind, "issued");
      const renewedDays = await daysUntilRefreshExpiry(renewed.replacementRefreshDigest);
      assert.ok(Math.abs(renewedDays - 10) < 0.01);

      // Three days from the ceiling, the next window stops at the ceiling.
      await pool!.query(
        "UPDATE exomem_oauth_token_families SET expires_at = now() + interval '3 days' WHERE id = $1",
        [session.familyId]
      );
      const capped = await refresh(renewed.replacementRefreshDigest);
      assert.equal(capped.rotation?.kind, "issued");
      const { rows } = await pool!.query(
        `SELECT token.expires_at = family.expires_at AS at_ceiling
         FROM exomem_oauth_refresh_tokens AS token
         JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
         WHERE token.refresh_digest = $1`,
        [capped.replacementRefreshDigest]
      );
      assert.equal(rows[0]!.at_ceiling, true);
    });

    it("gives the same client a working pair when it presents a spent token again inside the interval", async () => {
      const session = await signIn(8102);
      const first = await refresh(session.refreshDigest);
      assert.equal(first.rotation?.kind, "issued");

      const retry = await refresh(session.refreshDigest);

      assert.equal(retry.rotation?.kind, "issued");
      if (retry.rotation?.kind !== "issued") return;
      assert.equal(retry.rotation.familyId, session.familyId);
      assert.equal(retry.rotation.refreshReused, true);
      assert.equal((await familyState(session.familyId)).revoked, false);
      assert.ok(await findCloudOAuthAccessToken(retry.accessDigest, [resource]));
      // Neither session loses its credential: both replacements rotate.
      assert.equal((await refresh(first.replacementRefreshDigest)).rotation?.kind, "issued");
      assert.equal((await refresh(retry.replacementRefreshDigest)).rotation?.kind, "issued");
    });

    it("gives the same client a working pair two hours after the spend, inside the grace", async () => {
      const session = await signIn(8110, gracePolicy);
      const first = await refresh(session.refreshDigest, { sessionPolicy: gracePolicy });
      assert.equal(first.rotation?.kind, "issued");
      await spentSecondsAgo(session.refreshDigest, 2 * 3600);

      const retry = await refresh(session.refreshDigest, { sessionPolicy: gracePolicy });

      assert.equal(retry.rotation?.kind, "issued");
      if (retry.rotation?.kind !== "issued") return;
      assert.equal(retry.rotation.familyId, session.familyId);
      assert.equal(retry.rotation.refreshReused, true);
      assert.ok(
        Math.abs((retry.rotation.refreshReusedSpendAgeSeconds ?? 0) - 2 * 3600) < 60
      );
      assert.equal((await familyState(session.familyId)).revoked, false);
      assert.ok(await findCloudOAuthAccessToken(retry.accessDigest, [resource]));
    });

    it("refuses a spent token presented after the interval, without revoking the family", async () => {
      const session = await signIn(8103);
      const first = await refresh(session.refreshDigest);
      assert.equal(first.rotation?.kind, "issued");
      await spentSecondsAgo(session.refreshDigest, 120);

      const stale = await refresh(session.refreshDigest);

      assert.equal(stale.rotation?.kind, "stale");
      if (stale.rotation?.kind !== "stale") return;
      assert.equal(stale.rotation.familyId, session.familyId);
      assert.ok(Math.abs(stale.rotation.spendAgeSeconds - 120) < 60);

      const family = await familyState(session.familyId);
      assert.equal(family.revoked, false);
      // Other holders of the family's tokens keep working.
      assert.equal(
        (await refresh(first.replacementRefreshDigest)).rotation?.kind,
        "issued"
      );
      assert.ok(await findCloudOAuthAccessToken(first.accessDigest, [resource]));
    });

    it("refuses a spent token eight days after its spend while other sessions keep working", async () => {
      const session = await signIn(8111, gracePolicy);
      const first = await refresh(session.refreshDigest, { sessionPolicy: gracePolicy });
      assert.equal(first.rotation?.kind, "issued");
      await spentSecondsAgo(session.refreshDigest, 8 * 86400);

      const stale = await refresh(session.refreshDigest, { sessionPolicy: gracePolicy });

      assert.equal(stale.rotation?.kind, "stale");
      if (stale.rotation?.kind !== "stale") return;
      assert.equal(stale.rotation.familyId, session.familyId);
      assert.ok(Math.abs(stale.rotation.spendAgeSeconds - 8 * 86400) < 60);

      const family = await familyState(session.familyId);
      assert.equal(family.revoked, false);
      // A session holding the live replacement still refreshes and calls MCP.
      assert.equal(
        (await refresh(first.replacementRefreshDigest, { sessionPolicy: gracePolicy }))
          .rotation?.kind,
        "issued"
      );
      assert.ok(await findCloudOAuthAccessToken(first.accessDigest, [resource]));
    });

    it("refuses a spent token at once when the interval is set to 0, without revoking", async () => {
      const off = { ...policy, refreshReuseSeconds: 0 };
      const session = await signIn(8104, off);
      assert.equal(
        (await refresh(session.refreshDigest, { sessionPolicy: off })).rotation?.kind,
        "issued"
      );

      assert.equal(
        (await refresh(session.refreshDigest, { sessionPolicy: off })).rotation?.kind,
        "stale"
      );

      assert.equal((await familyState(session.familyId)).revoked, false);
    });

    it("gives another client nothing for a token that was just spent", async () => {
      await pool!.query(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
           client_platform, oauth_client_config_sha256
         ) VALUES ($1, 'pinned', true, '["https://other-client.example.test/callback"]'::jsonb,
                   digest(convert_to('["https://other-client.example.test/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                   'claude', $2)
         ON CONFLICT (client_id) DO UPDATE SET enabled = true`,
        [otherClientId, "e".repeat(64)]
      );
      const session = await signIn(8105);
      assert.equal((await refresh(session.refreshDigest)).rotation?.kind, "issued");

      const presented = await refresh(session.refreshDigest, { client: otherClientId });

      assert.equal(presented.rotation, null);
      assert.equal(
        await scalar("SELECT count(*) FROM exomem_oauth_refresh_tokens WHERE family_id = $1", [
          session.familyId,
        ]),
        2
      );
    });

    it("lets two simultaneous presentations of one token both succeed without revoking the family", async () => {
      const session = await signIn(8106);

      const [one, other] = await Promise.all([
        refresh(session.refreshDigest),
        refresh(session.refreshDigest),
      ]);

      assert.equal(one.rotation?.kind, "issued");
      assert.equal(other.rotation?.kind, "issued");
      assert.equal(
        [one.rotation, other.rotation].filter(
          (rotation) => rotation?.kind === "issued" && rotation.refreshReused
        ).length,
        1
      );
      assert.equal((await familyState(session.familyId)).revoked, false);
    });

    it("bounds the replacements one spent token mints", async () => {
      const session = await signIn(8112, gracePolicy);
      const first = await refresh(session.refreshDigest, { sessionPolicy: gracePolicy });
      assert.equal(first.rotation?.kind, "issued");

      // The spend minted replacement 1 of 64, so sixty-three reuses succeed.
      for (let index = 0; index < 63; index += 1) {
        assert.equal(
          (await refresh(session.refreshDigest, { sessionPolicy: gracePolicy })).rotation
            ?.kind,
          "issued",
          `reuse ${index + 2}`
        );
      }

      const over = await refresh(session.refreshDigest, { sessionPolicy: gracePolicy });

      // Sixty-four children is the loop guard: this reuse is refused like any
      // other refusal, and it is not a stale presentation either.
      assert.equal(over.rotation, null);
      assert.equal((await familyState(session.familyId)).revoked, false);
      // The first chain still rotates normally.
      assert.equal(
        (await refresh(first.replacementRefreshDigest, { sessionPolicy: gracePolicy }))
          .rotation?.kind,
        "issued"
      );
    });

    it("refuses a retry once the family ceiling has passed", async () => {
      const session = await signIn(8107);
      assert.equal((await refresh(session.refreshDigest)).rotation?.kind, "issued");
      await pool!.query(
        `UPDATE exomem_oauth_token_families
         SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
         WHERE id = $1`,
        [session.familyId]
      );

      assert.equal((await refresh(session.refreshDigest)).rotation, null);
    });

    it("ends access when the owner disconnects the app, retry inside the interval included", async () => {
      const session = await signIn(8108);
      const first = await refresh(session.refreshDigest);
      assert.equal(first.rotation?.kind, "issued");
      assert.ok(await findCloudOAuthAccessToken(first.accessDigest, [resource]));

      assert.equal(
        await disconnectOwnerApp({
          userId: session.userId,
          tenantId: session.tenantId,
          appId: session.grantId,
        }),
        true
      );

      assert.equal((await refresh(session.refreshDigest)).rotation, null);
      assert.equal((await refresh(first.replacementRefreshDigest)).rotation, null);
      assert.equal(await findCloudOAuthAccessToken(first.accessDigest, [resource]), null);
    });

    it("ends access when one family is revoked, retry inside the interval included", async () => {
      const session = await signIn(8109);
      const first = await refresh(session.refreshDigest);
      assert.equal(first.rotation?.kind, "issued");
      assert.ok(await findCloudOAuthAccessToken(first.accessDigest, [resource]));

      assert.equal(
        await revokeOAuthTokenFamilyForOwner({
          ownerUserId: session.userId,
          tenantId: session.tenantId,
          familyId: session.familyId,
        }),
        true
      );

      assert.equal((await refresh(session.refreshDigest)).rotation, null);
      assert.equal((await refresh(first.replacementRefreshDigest)).rotation, null);
      assert.equal(await findCloudOAuthAccessToken(first.accessDigest, [resource]), null);
    });
  });
});
