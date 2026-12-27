import { randomUUID } from "node:crypto";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import {
  CIMD_DEFAULT_TTL_SECONDS,
  MAX_OAUTH_CLIENT_ID_LENGTH,
  MAX_OAUTH_CLIENT_REDIRECTS,
  documentDigest,
  fetchCimdMetadata,
  cimdRedirectsAdmissible,
  oauthClientConfigSha256,
  type CimdFetchedMetadata,
  type GenericClientRegistration,
} from "./oauth-client-admission";
import { oauthClientContext } from "./oauth-client-identity";
import type { SecretEnvelope } from "./security";
import {
  ExomemCloudConfigurationError,
  loadExomemCloudResource,
  type EnvironmentSource,
} from "./cloud-config";
import { CONNECTABLE_EFFECTIVE_STATES, FIRST_PAYMENT_SOURCE_STATES } from "./entitlements";
import { cloudReviewerAccessEnabled } from "./cloud-reviewer-access-store";
import {
  OAUTH_FAMILY_END_REASON,
  type OAuthFamilyEndReason,
} from "./oauth-family-end";
import { loadOAuthSessionPolicy, type OAuthSessionPolicy } from "./oauth-session-policy";
import { notifyEndedAppSessions, SIGNOUT_LOOKBACK_HOURS } from "./oauth-signout-notice";

export type OAuthTokenContext = {
  grantId: string;
  familyId: string;
  clientId: string;
  resource: string;
  scopes: string[];
  refreshAllowed?: boolean;
  refreshInserted?: boolean;
  /** Rotation only: a spent token came back from its own client inside the reuse interval. */
  refreshReused?: boolean;
  /** Rotation reuse only: seconds between the presented token's spend and this reuse. */
  refreshReusedSpendAgeSeconds?: number;
};

/** What one refresh-token presentation did. */
export type OAuthRefreshRotation =
  | ({ kind: "issued" } & OAuthTokenContext)
  | {
      /**
       * The presented token was spent by its own client beyond the reuse
       * interval: refused, and deliberately not a family revocation, so the
       * sessions holding the family's other tokens keep working.
       */
      kind: "stale";
      familyId: string;
      /** Seconds between the presented token's spend and its refused reuse. */
      spendAgeSeconds: number;
    };

export type ApprovedOAuthClient = {
  id: string;
  clientId: string;
  redirectUris: string[];
  admissionMode: "pinned" | "cimd";
};

const MAX_PENDING_OAUTH_AUTHORIZATIONS = 2_000;
// A loop guard for a client stuck re-presenting one spent token: parallel
// sessions sharing a stored credential legitimately reuse one spend dozens of
// times, and past the bound the extra presentations refuse like any other. It
// does not bound a thief — every minted token can fan out again, so only
// revoking the family or the grant ends what a stolen token starts.
export const MAX_SPENT_TOKEN_REPLACEMENTS = 64;

async function withCohortLock<T>(work: (tx: ExomemSql) => Promise<T>): Promise<T> {
  return withExomemTransaction(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock_shared(hashtext('exomem-hosted-alpha-cohort'))`;
    return work(tx);
  });
}

/**
 * Register an unknown CIMD client at first authorization, but only when the host
 * serving its metadata document is on the operator-curated allowlist.
 *
 * This deliberately relaxes the older invariant that runtime authorization never
 * creates a client. It has to: every ChatGPT connector carries its own connectorId,
 * therefore its own client.json, therefore its own configuration digest. Waiting for
 * an operator to pre-register each one means no ChatGPT user but the operator can
 * ever connect.
 *
 * The caller's trigger is "admission returned nothing", not "no row exists".
 * Expired CIMD clients are disabled, and later retired, rather than deleted (see
 * `pruneExpiredOAuthState`), so a returning connector whose metadata TTL lapsed
 * has a row that is present, stale and unusable. Only an upsert clears it. A
 * retired row holds no slot, so reviving it needs a free one, like a new client.
 *
 * Returns null on every failure, and the caller must treat that identically to an
 * unknown client, so this path cannot be used to enumerate admitted hosts.
 */
export async function registerAdmittedCimdClient(
  clientId: string,
  dependencies: { fetchCimd?: (clientId: string) => Promise<CimdFetchedMetadata> } = {}
): Promise<ApprovedOAuthClient | null> {
  if (clientId.length > MAX_OAUTH_CLIENT_ID_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  const host = url.hostname.toLowerCase();

  // Allowlist before network. An unlisted host must cost one indexed lookup and
  // never an outbound fetch, or this becomes a request-forgery amplifier driven
  // by an unauthenticated caller. The generic lane carries the same rule: with
  // it off, an unlisted host is refused here exactly like an unknown client.
  const { rows: admittedRows } = await executeExomemSql`
    /* exomem:resolve-admitted-cimd-host */
    SELECT platform FROM exomem_oauth_admitted_cimd_hosts WHERE host = ${host} LIMIT 1
  `;
  const platform = (admittedRows[0] as { platform: "claude" | "openai" } | undefined)?.platform ?? null;
  if (platform === null && !(await genericClientLaneEnabled())) return null;

  let fetched: CimdFetchedMetadata;
  try {
    fetched = await (dependencies.fetchCimd ?? fetchCimdMetadata)(clientId);
  } catch {
    return null;
  }
  const redirectUris = fetched.document.redirect_uris;
  if (redirectUris.length === 0 || redirectUris.length > MAX_OAUTH_CLIENT_REDIRECTS) return null;
  // `parseCimdDocument` proves the list is a list of strings; it does not judge
  // what is in it, and this path never reaches the operator normaliser that
  // would. Without this the only thing deciding where an authorization code is
  // delivered is the document itself, which is the one input an admitted host
  // controls entirely.
  if (!cimdRedirectsAdmissible(redirectUris, host)) return null;

  // An allowlisted host pins its platform's artifact configuration; an unlisted
  // host names no platform, so the row keeps both NULL (their CHECK requires it)
  // and counts in the generic partition it was admitted through.
  const configSha256 = platform
    ? oauthClientConfigSha256({ platform, admissionMode: "cimd", clientId, redirectUris })
    : null;
  const partition = platform ? "auto_registered" : "generic";
  const redirectJson = JSON.stringify(redirectUris);
  const clientContext = oauthClientContext(redirectUris);
  const provenance = JSON.stringify({
    version: 1,
    mode: "cimd",
    host,
    documentDigest: documentDigest(fetched.raw).toString("hex"),
  });

  return withCohortLock(async (tx) => {
    const { rows } = await tx`
      /* exomem:register-admitted-cimd-client */
      WITH available AS (
        SELECT exomem_oauth_client_partition_available_for(${clientId}, ${partition}) AS allowed
      )
      INSERT INTO exomem_oauth_clients (
        client_id, admission_mode, enabled, auto_registered, metadata_provenance,
        redirect_uris, redirect_uris_digest, metadata_document_digest,
        metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at, cimd_host,
        client_platform, oauth_client_config_sha256, authority_version, client_name,
        client_context
      )
      SELECT ${clientId}, 'cimd', true, true, ${provenance}::jsonb,
             ${redirectJson}::jsonb,
             digest(convert_to(${redirectJson}::jsonb::text, 'utf8'), 'sha256'),
             ${documentDigest(fetched.raw)},
             now(), ${CIMD_DEFAULT_TTL_SECONDS},
             now() + (${CIMD_DEFAULT_TTL_SECONDS} * interval '1 second'),
             ${host}, ${platform}, ${configSha256}, gen_random_uuid(),
             ${fetched.clientName ?? null}, ${clientContext}
      FROM available
      -- An unlisted host is written only while the lane admits generic
      -- clients, checked in the same statement as the write: the lane check
      -- above spares the fetch, this one cannot be crossed by a lane flip in
      -- between. An allowlisted host needs no lane.
      WHERE available.allowed
        AND (${platform}::text IS NOT NULL OR exomem_oauth_generic_client_admitted('generic'))
      ON CONFLICT (client_id) DO UPDATE
      SET metadata_provenance = EXCLUDED.metadata_provenance,
          redirect_uris = EXCLUDED.redirect_uris,
          redirect_uris_digest = EXCLUDED.redirect_uris_digest,
          metadata_document_digest = EXCLUDED.metadata_document_digest,
          metadata_fetched_at = EXCLUDED.metadata_fetched_at,
          metadata_ttl_seconds = EXCLUDED.metadata_ttl_seconds,
          metadata_expires_at = EXCLUDED.metadata_expires_at,
          cimd_host = EXCLUDED.cimd_host,
          client_platform = EXCLUDED.client_platform,
          oauth_client_config_sha256 = EXCLUDED.oauth_client_config_sha256,
          client_name = EXCLUDED.client_name,
          -- Not client_context: a metadata re-registration is not a fresh
          -- registration, so it keeps the stored default; owner choices sit
          -- on the grant's override and are untouched either way.
          enabled = true,
          retired_at = NULL,
          authority_version = gen_random_uuid(),
          updated_at = now()
        -- Restricted to rows this path itself created. An operator-managed or
        -- bootstrap-pinned client must never be rewritten by an anonymous caller,
        -- however well its document validates.
        WHERE exomem_oauth_clients.auto_registered = true
          AND exomem_oauth_clients.reviewer_bootstrap_ever_authorized = false
      RETURNING id, client_id, redirect_uris, admission_mode
    `;
    const row = rows[0] as
      | {
          id: string;
          client_id: string;
          redirect_uris: string[];
          admission_mode: "pinned" | "cimd";
        }
      | undefined;
    return row
      ? {
          id: row.id,
          clientId: row.client_id,
          redirectUris: row.redirect_uris,
          admissionMode: row.admission_mode,
        }
      : null;
  });
}

type RegisteredGenericMcpClient = {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  issuedAt: Date;
};

/**
 * Register a generic MCP client (RFC 7591) while the generic lane is enabled.
 *
 * Registration grants a row, not access. The client still has to be admitted at
 * every stage by `exomem_oauth_generic_client_admitted`, and it reaches a tenant
 * only where an invite or an existing ownership already entitles the person who
 * signs in. Nothing here creates a tenant, entitlement, grant or token.
 *
 * The identifier is always server-assigned, so this path can create a generic
 * client and nothing else: it never names, enables or rewrites an existing row.
 * Returns null on every refusal (lane disabled, partition full, collision); the
 * route tells a full partition from the rest by the lane flag, and answers the
 * others identically. Registration takes no cohort lock and retires nothing: the
 * sweep keeps free slots in the partition (`selectUnusedGenericClientCandidates`).
 */
export async function registerGenericMcpClient(
  registration: GenericClientRegistration,
  dependencies: { newClientId?: () => string } = {}
): Promise<RegisteredGenericMcpClient | null> {
  const clientId = (dependencies.newClientId ?? randomUUID)();
  const redirectJson = JSON.stringify(registration.redirectUris);
  const provenance = JSON.stringify({ version: 1, mode: "generic" });
  return withExomemTransaction(async (tx) => {
    // The partition check locks the generic partition's counter row until this
    // transaction commits, which serialises registrations: a concurrent burst
    // cannot push the partition past its bound.
    const { rows } = await tx`
      /* exomem:register-generic-mcp-client */
      INSERT INTO exomem_oauth_clients (
        client_id, admission_mode, enabled, auto_registered, metadata_provenance,
        redirect_uris, redirect_uris_digest, client_name, authority_version, client_context
      )
      SELECT ${clientId}, 'generic', true, false, ${provenance}::jsonb,
             ${redirectJson}::jsonb,
             digest(convert_to(${redirectJson}::jsonb::text, 'utf8'), 'sha256'),
             ${registration.clientName}, gen_random_uuid(),
             ${oauthClientContext(registration.redirectUris)}
      -- Register only while a generic client would be admitted, and only into
      -- the generic partition, in the same statement as the insert.
      WHERE exomem_oauth_generic_client_admitted('generic')
        AND exomem_oauth_generic_client_partition_available()
      ON CONFLICT (client_id) DO NOTHING
      RETURNING client_id, client_name, redirect_uris, created_at
    `;
    const row = rows[0] as
      | { client_id: string; client_name: string | null; redirect_uris: string[]; created_at: Date }
      | undefined;
    return row
      ? {
          clientId: row.client_id,
          clientName: row.client_name,
          redirectUris: row.redirect_uris,
          issuedAt: row.created_at,
        }
      : null;
  });
}

/**
 * The metadata state behind a refused refresh of `clientId`. `not_eligible`:
 * this is no live refresh token, under a grant that is not revoked, of a
 * self-registered CIMD connector, so no fetch can help and the refusal stands.
 * Otherwise `lapsed` when the connector's metadata document has expired, and
 * `fresh` when it has not, for example because another request fetched it
 * after this rotation was refused. A caller must hold a live refresh token to
 * cause a fetch. Live here means what the rotation's grace rule means:
 * unconsumed, or spent inside the reuse interval — a shared client whose
 * metadata lapses must still refetch for a same-client spent token, or every
 * parallel session holding it is signed out instead.
 */
export async function refreshCimdMetadataState(input: {
  refreshDigest: Buffer;
  clientId: string;
  sessionPolicy?: OAuthSessionPolicy;
}): Promise<"not_eligible" | "fresh" | "lapsed"> {
  const { refreshReuseSeconds } = input.sessionPolicy ?? loadOAuthSessionPolicy();
  const { rows } = await executeExomemSql`
    /* exomem:refresh-cimd-metadata-state */
    SELECT client.metadata_expires_at <= now() AS lapsed
    FROM exomem_oauth_refresh_tokens AS token
    JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
    JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = family.grant_id
    JOIN exomem_oauth_clients AS client ON client.id = family.client_id
    WHERE token.refresh_digest = ${input.refreshDigest}
      AND token.expires_at > now()
      AND (
        token.consumed_at IS NULL
        OR token.consumed_at > exomem_oauth_refresh_reuse_opens_at(${refreshReuseSeconds}::int)
      )
      AND family.revoked_at IS NULL AND family.expires_at > now()
      AND oauth_grant.revoked_at IS NULL
      AND client.client_id = ${input.clientId}
      AND client.admission_mode = 'cimd'
      AND client.auto_registered
      AND client.reviewer_bootstrap_ever_authorized = false
      AND client.metadata_expires_at IS NOT NULL
  `;
  const row = rows[0] as { lapsed: boolean } | undefined;
  if (!row) return "not_eligible";
  return row.lapsed ? "lapsed" : "fresh";
}

/**
 * The token family of a refresh token that is live (unspent, unexpired, in a live family) and that
 * `clientId` itself holds, or null for anything else. A caller meters a refresh per family only
 * for such a token, so a made-up credential, a spent one that a thief replays and another client's
 * token each cost no row and cannot spend the family's limit for the person who holds the live
 * one. A family, not its grant, is the unit: a grant is unique per user, client and resource, so
 * one client ID used on several devices puts one family per device on the same grant. The digest
 * column is unique, so this is one probe.
 */
export async function findLiveRefreshTokenFamilyId(
  refreshDigest: Buffer,
  clientId: string
): Promise<string | null> {
  const { rows } = await executeExomemSql`
    /* exomem:refresh-token-live-family */
    SELECT family.id
    FROM exomem_oauth_refresh_tokens AS token
    JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
    JOIN exomem_oauth_clients AS client ON client.id = family.client_id
    WHERE token.refresh_digest = ${refreshDigest}
      AND client.client_id = ${clientId}
      AND token.consumed_at IS NULL
      AND token.expires_at > now()
      AND family.revoked_at IS NULL
      AND family.expires_at > now()
  `;
  return (rows[0] as { id: string } | undefined)?.id ?? null;
}

/** Whether `clientId` names a client that holds its registration: a row that is not retired. */
export async function oauthClientIsRegistered(clientId: string): Promise<boolean> {
  const { rows } = await executeExomemSql`
    /* exomem:oauth-client-is-registered */
    SELECT EXISTS (
      SELECT 1 FROM exomem_oauth_clients
      WHERE client_id = ${clientId} AND retired_at IS NULL
    ) AS registered
  `;
  return rows[0]?.registered === true;
}

/** Whether the generic lane admits clients now; the metadata document advertises registration only then. */
export async function genericClientLaneEnabled(): Promise<boolean> {
  const { rows } = await executeExomemSql`
    /* exomem:generic-client-lane-enabled */
    SELECT exomem_oauth_generic_client_admitted('generic') AS enabled
  `;
  return rows[0]?.enabled === true;
}

export async function createAuthorizationTransaction(input: {
  transactionDigest: Buffer;
  stateDigest: Buffer;
  stateEnvelope: SecretEnvelope;
  formNonceDigest: Buffer;
  continuationBinding: Buffer;
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  pkceChallenge: string;
  expiresAt: Date;
  networkDigest: Buffer;
}): Promise<{ id: string; displaced: boolean } | null> {
  return withCohortLock(async (tx) => {
    const { rows } = await tx`
    /* exomem:create-oauth-authorization-transaction */
    WITH cutoff AS MATERIALIZED (
      SELECT clock_timestamp() AS at
    ),
    -- Retires any Hosted reviewer bootstrap authority that was left active:
    -- its pinned client was enabled only for that authority's window.
    expired_bootstraps AS (
      UPDATE exomem_marketplace_reviewer_oauth_bootstrap_authorities
      SET state = 'expired', expired_at = cutoff.at
      FROM cutoff
      WHERE state = 'active' AND expires_at <= cutoff.at
      RETURNING oauth_client_id
    ), disabled_bootstrap_clients AS (
      UPDATE exomem_oauth_clients AS client
      SET enabled = false, authority_version = gen_random_uuid(), updated_at = cutoff.at
      FROM cutoff
      WHERE client.id IN (SELECT oauth_client_id FROM expired_bootstraps)
      RETURNING client.id
    ), pruned AS (
      DELETE FROM exomem_oauth_authorization_transactions
      WHERE id IN (
        SELECT transaction.id
        FROM exomem_oauth_authorization_transactions AS transaction
        CROSS JOIN cutoff
        WHERE transaction.expires_at <= cutoff.at
           OR transaction.consumed_at < cutoff.at - interval '1 day'
        ORDER BY expires_at
        LIMIT 50
      )
      RETURNING id
    ), admitted AS MATERIALIZED (
      SELECT client.id
      FROM exomem_oauth_clients AS client
      CROSS JOIN cutoff
      WHERE client.client_id = ${input.clientId}
        AND client.redirect_uris_digest = digest(convert_to(client.redirect_uris::text, 'utf8'), 'sha256')
        AND NOT EXISTS (
          SELECT 1 FROM expired_bootstraps AS expired
          WHERE expired.oauth_client_id = client.id
        )
        AND exomem_oauth_client_admitted(
          client.admission_mode, client.enabled, client.metadata_document_digest,
          client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
          client.cimd_host, client.client_platform, true, cutoff.at
        )
    ), pending AS MATERIALIZED (
      SELECT transaction.id, transaction.network_digest, transaction.expires_at,
             count(*) OVER network AS places, min(transaction.expires_at) OVER network AS oldest
      FROM exomem_oauth_authorization_transactions AS transaction
      CROSS JOIN cutoff
      WHERE transaction.consumed_at IS NULL AND transaction.expires_at > cutoff.at
      WINDOW network AS (PARTITION BY transaction.network_digest)
    ),
    -- When every place is taken, one goes: the oldest of the network that holds the most. The order
    -- covers every row, so that starts at the same moment each find a row of their own. A client
    -- that is not admitted takes no place.
    displaced AS (
      DELETE FROM exomem_oauth_authorization_transactions
      WHERE id = (
        SELECT transaction.id
        FROM pending
        JOIN exomem_oauth_authorization_transactions AS transaction ON transaction.id = pending.id
        WHERE pending.network_digest IS NOT NULL AND transaction.consumed_at IS NULL
          AND EXISTS (SELECT 1 FROM admitted)
          AND (SELECT count(*) FROM pending) >= ${MAX_PENDING_OAUTH_AUTHORIZATIONS}
        ORDER BY pending.places DESC, pending.oldest, pending.expires_at
        LIMIT 1
        FOR UPDATE OF transaction SKIP LOCKED
      )
      RETURNING id
    )
    INSERT INTO exomem_oauth_authorization_transactions (
      transaction_digest, client_id, redirect_uri, resource, requested_scopes,
       state_digest, state_envelope, form_nonce_digest, continuation_binding, pkce_challenge,
       expires_at, network_digest
    )
    SELECT ${input.transactionDigest}, admitted.id, ${input.redirectUri}, ${input.resource},
            ${input.scopes}, ${input.stateDigest}, ${JSON.stringify(input.stateEnvelope)}::jsonb,
            ${input.formNonceDigest}, ${input.continuationBinding},
           ${input.pkceChallenge}, ${input.expiresAt.toISOString()}::timestamptz,
           ${input.networkDigest}
    FROM admitted
    WHERE (SELECT count(*) FROM pending) < ${MAX_PENDING_OAUTH_AUTHORIZATIONS}
       OR EXISTS (SELECT 1 FROM displaced)
    ON CONFLICT DO NOTHING
    RETURNING id, EXISTS (SELECT 1 FROM displaced) AS displaced
  `;
    const row = rows[0] as { id: string; displaced: boolean } | undefined;
    return row ? { id: row.id, displaced: row.displaced } : null;
  });
}

export type PendingOAuthAuthorization = {
  clientId: string;
  /**
   * The name the client gave itself (`exomem_oauth_clients.client_name`): the
   * sanitised `client_name` from its RFC 7591 registration or its metadata
   * document. Null when the client declared no readable name. It is
   * self-asserted, so the consent page must show it as the client's own claim.
   */
  clientName: string | null;
  reviewerCredentialId: string | null;
  redirectUri: string;
  resource: string;
  scopes: string[];
  stateEnvelope: SecretEnvelope;
  stateDigest: Buffer;
  formNonceDigest: Buffer;
  continuationBinding: Buffer;
  pkceChallenge: string;
};

export async function findPendingOAuthAuthorization(
  transactionDigest: Buffer
): Promise<PendingOAuthAuthorization | null> {
  return withCohortLock(async (tx) => {
    const { rows } = await tx`
    /* exomem:find-pending-oauth-authorization */
    SELECT client.client_id, client.client_name, transaction.reviewer_credential_id, transaction.redirect_uri, transaction.resource,
           transaction.requested_scopes, transaction.state_envelope, transaction.state_digest,
           transaction.form_nonce_digest, transaction.continuation_binding, transaction.pkce_challenge
    FROM exomem_oauth_authorization_transactions AS transaction
    JOIN exomem_oauth_clients AS client ON client.id = transaction.client_id
    WHERE transaction.transaction_digest = ${transactionDigest}
      AND transaction.consumed_at IS NULL
      AND transaction.expires_at > now()
      AND client.redirect_uris_digest = digest(convert_to(client.redirect_uris::text, 'utf8'), 'sha256')
      AND transaction.reviewer_bootstrap_authority_id IS NULL
      AND transaction.candidate_id IS NULL
      AND exomem_oauth_client_admitted(
        client.admission_mode, client.enabled, client.metadata_document_digest,
        client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
        client.cimd_host, client.client_platform, true, now()
      )
    LIMIT 1
  `;
    const row = rows[0] as
      | {
          client_id: string;
          client_name: string | null;
          reviewer_credential_id: string | null;
          redirect_uri: string;
          resource: string;
          requested_scopes: string[];
          state_envelope: SecretEnvelope;
          state_digest: Uint8Array;
          form_nonce_digest: Uint8Array;
          continuation_binding: Uint8Array;
          pkce_challenge: string;
        }
      | undefined;
    return row
      ? {
          clientId: row.client_id,
          clientName: row.client_name ?? null,
          reviewerCredentialId: row.reviewer_credential_id ?? null,
          redirectUri: row.redirect_uri,
          resource: row.resource,
          scopes: row.requested_scopes,
          stateEnvelope: row.state_envelope,
          stateDigest: Buffer.from(row.state_digest),
          formNonceDigest: Buffer.from(row.form_nonce_digest),
          continuationBinding: Buffer.from(row.continuation_binding),
          pkceChallenge: row.pkce_challenge,
        }
      : null;
  });
}

/** Attaches a client grant/code to an already entitled browser-session owner; no capacity or lifecycle row is touched. */
export async function attachExistingOwnerAuthorizationAtomic(input: {
  sessionId: string;
  transactionDigest: Buffer;
  codeDigest: Buffer;
  codeExpiresAt: Date;
}): Promise<{ grantId: string; tenantId: string } | null> {
  const acceptedResources = loadExomemCloudResource().acceptedResources;
  const cloudReviewersEnabled = cloudReviewerAccessEnabled();
  return withCohortLock(async (tx) => {
    const locked = await tx`
    SELECT tenant.id
    FROM exomem_sessions AS session
    JOIN exomem_tenants AS tenant ON tenant.id = session.tenant_id AND tenant.owner_user_id = session.user_id
    WHERE session.id = ${input.sessionId}::uuid
      AND session.revoked_at IS NULL AND session.expires_at > now()
    FOR UPDATE OF tenant
  `;
    if (!locked.rows[0]) return null;
    // The entitlement join is `canConnect` (entitlements.ts) in SQL. A tenant that awaits
    // its first payment is also `provisioning`, so its source state is what refuses it.
    const { rows } = await tx`
    /* exomem:attach-existing-owner-oauth */
    WITH session AS (
      SELECT session.id, session.user_id, session.tenant_id, session.reviewer_credential_id
      FROM exomem_sessions AS session
      JOIN exomem_tenants AS tenant ON tenant.id = session.tenant_id AND tenant.owner_user_id = session.user_id
      LEFT JOIN exomem_marketplace_reviewer_credentials AS credential
        ON credential.id = session.reviewer_credential_id
       AND credential.revoked_at IS NULL
       AND credential.expires_at > now()
      JOIN exomem_entitlements AS entitlement
        ON entitlement.tenant_id = session.tenant_id
       AND entitlement.effective_state = ANY(${[...CONNECTABLE_EFFECTIVE_STATES]}::text[])
       AND NOT (entitlement.source_state = ANY(${[...FIRST_PAYMENT_SOURCE_STATES]}::text[]))
      WHERE session.id = ${input.sessionId}::uuid
        AND session.revoked_at IS NULL AND session.expires_at > now()
        AND (session.reviewer_credential_id IS NULL OR credential.id IS NOT NULL)
        AND (credential.credential_kind IS DISTINCT FROM 'cloud_provider_review' OR (
          ${cloudReviewersEnabled} AND exomem_cloud_reviewer_authorized(credential.id, session.tenant_id, session.user_id, NULL)
        ))
        AND (
          (
            tenant.marketplace_reviewer_purpose = false
            AND session.reviewer_credential_id IS NULL
          )
          OR (
            tenant.marketplace_reviewer_purpose = true
            AND credential.id IS NOT NULL
            AND credential.owner_user_id = session.user_id
            AND credential.tenant_id = session.tenant_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM exomem_oauth_account_blocks AS block
          WHERE block.tenant_id = session.tenant_id AND block.owner_user_id = session.user_id
        )
      FOR UPDATE OF session, tenant
    ),
    transaction AS (
      SELECT transaction.id, transaction.client_id, transaction.redirect_uri,
             transaction.resource, transaction.requested_scopes, transaction.pkce_challenge,
             transaction.reviewer_credential_id
      FROM exomem_oauth_authorization_transactions AS transaction
      JOIN exomem_oauth_clients AS client ON client.id = transaction.client_id
        AND client.redirect_uris_digest = digest(convert_to(client.redirect_uris::text, 'utf8'), 'sha256')
      CROSS JOIN session
      LEFT JOIN exomem_marketplace_reviewer_credentials AS credential
        ON credential.id = transaction.reviewer_credential_id
       AND credential.revoked_at IS NULL
       AND credential.expires_at > now()
      WHERE transaction.transaction_digest = ${input.transactionDigest}
        AND transaction.consumed_at IS NULL AND transaction.expires_at > now()
        AND (transaction.reviewer_credential_id IS NULL OR credential.id IS NOT NULL)
        AND (transaction.reviewer_credential_id IS NULL OR (
          transaction.resource = ANY(${[...acceptedResources]}::text[]) AND ${cloudReviewersEnabled}
            AND exomem_cloud_reviewer_authorized(credential.id, session.tenant_id, session.user_id, client.client_platform)
        ))
        AND (
          transaction.reviewer_credential_id IS NULL
          OR (credential.provider = 'anthropic' AND client.client_platform = 'claude')
          OR (credential.provider = 'openai' AND client.client_platform = 'openai')
        )
        AND transaction.candidate_id IS NULL
        AND exomem_oauth_client_admitted(
          client.admission_mode, client.enabled, client.metadata_document_digest,
          client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
          client.cimd_host, client.client_platform, true, now()
        )
      FOR UPDATE OF transaction
    ),
    oauth_grant AS (
      INSERT INTO exomem_oauth_grants (
        user_id, tenant_id, client_id, resource, scopes, refresh_allowed,
        authorization_transaction_id, reviewer_credential_id
      )
      SELECT session.user_id, session.tenant_id, transaction.client_id, transaction.resource,
             array_remove(transaction.requested_scopes, 'offline_access'),
             'offline_access' = ANY(transaction.requested_scopes), transaction.id,
             transaction.reviewer_credential_id
      FROM session CROSS JOIN transaction
      WHERE session.reviewer_credential_id IS NOT DISTINCT FROM transaction.reviewer_credential_id
      ON CONFLICT (user_id, tenant_id, client_id, resource) WHERE revoked_at IS NULL
      DO UPDATE SET scopes = EXCLUDED.scopes,
                    refresh_allowed = EXCLUDED.refresh_allowed,
                    authorization_transaction_id = EXCLUDED.authorization_transaction_id,
                    updated_at = now()
      WHERE exomem_oauth_grants.reviewer_credential_id
            IS NOT DISTINCT FROM EXCLUDED.reviewer_credential_id
        AND exomem_oauth_grants.candidate_id IS NULL
      RETURNING id, tenant_id, reviewer_credential_id
    ),
    code AS (
      INSERT INTO exomem_oauth_authorization_codes (
        code_digest, grant_id, client_id, redirect_uri, resource, pkce_challenge, refresh_allowed, expires_at,
        reviewer_credential_id
      )
      SELECT ${input.codeDigest}, oauth_grant.id, transaction.client_id, transaction.redirect_uri,
             transaction.resource, transaction.pkce_challenge,
             'offline_access' = ANY(transaction.requested_scopes),
             LEAST(${input.codeExpiresAt.toISOString()}, credential.expires_at),
             transaction.reviewer_credential_id
      FROM oauth_grant CROSS JOIN transaction
      LEFT JOIN exomem_marketplace_reviewer_credentials AS credential
        ON credential.id = oauth_grant.reviewer_credential_id
       AND credential.revoked_at IS NULL
       AND credential.expires_at > now()
      WHERE oauth_grant.reviewer_credential_id IS NULL OR credential.id IS NOT NULL
      RETURNING grant_id
    ),
    consumed AS (
      UPDATE exomem_oauth_authorization_transactions AS transaction_row
      SET consumed_at = now(), network_digest = NULL, redeemed_session_id = session.id
      FROM transaction CROSS JOIN session CROSS JOIN code
      WHERE transaction_row.id = transaction.id
      RETURNING transaction_row.id
    )
    SELECT oauth_grant.id AS grant_id, oauth_grant.tenant_id FROM oauth_grant CROSS JOIN consumed
  `;
    const row = rows[0] as { grant_id: string; tenant_id: string } | undefined;
    return row ? { grantId: row.grant_id, tenantId: row.tenant_id } : null;
  });
}

/** Default for `EXOMEM_OAUTH_LAPSED_CONNECTOR_GRACE_HOURS`: 14 days. */
const DEFAULT_LAPSED_CONNECTOR_GRACE_HOURS = 336;
/** Default for `EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS`: 24 hours. */
const DEFAULT_IDLE_CLIENT_GRACE_HOURS = 24;

// Each sweep retires at most this many clients per partition. It runs every minute, so it retires
// 60,000 an hour. This pace sets how long idle clients linger; `GENERIC_PARTITION_FREE_SLOTS`
// keeps registrations from waiting on it.
const RETIREMENTS_PER_PARTITION_PER_SWEEP = 1_000;

// The free slots that the sweep keeps in the generic partition, which is also the most it retires
// in one run (`retireUnusedGenericClients`). Each minute the sweep restores up to this many free
// slots, once a flood's first clients pass the floor below, and people share whatever the flood
// leaves before the next sweep: a flood of 14,500 a minute leaves about 500. One IPv4 address
// registers at most 50 a minute (`oauthClientRegisterIp`: 500 in 10 minutes). One IPv6 /48
// registers at most 500 a minute (`oauthClientRegisterIpv6Prefix`: 5,000 in 10 minutes), however
// many /64s it spans. So 15,000 a minute takes more than 30 /48 networks registering at once, or
// more than 300 IPv4 addresses, and such a flood outruns the sweep: every registration then gets
// 429 until it stops or its clients pass the floor. So does one that registers more than the
// partition's free slots inside the first hour, before any of its clients can retire: about 17 /48
// networks at their 30,000 an hour, or about 167 IPv4 addresses at their 3,000, fill an empty
// 500,000.
export const GENERIC_PARTITION_FREE_SLOTS = 15_000;

// The sweep never retires a client for its slot unless it has been untouched this long. It covers a
// person who registered an app and is part-way through connecting, with no authorization
// transaction yet, or none left: a waitlist, a checkout or a late email.
const UNUSED_GENERIC_CLIENT_FLOOR_SECONDS = 60 * 60;

// The selection reads candidates in batches, and filters each batch with one read of the
// live-authority view. A batch is at least this large, so a small shortfall still looks past a few
// clients that hold an authorization in progress, and the selection stops after this many batches,
// so a crowd of such clients cannot keep it reading. Stopping early retires fewer clients and the
// next sweep carries on.
const UNUSED_GENERIC_CLIENT_MIN_BATCH = 100;
const UNUSED_GENERIC_CLIENT_MAX_BATCHES = 4;

export type OAuthClientRetirementGrace = {
  /**
   * Hours after its metadata expired before a disabled auto-registered CIMD
   * client that once held a grant retires.
   */
  lapsedConnectorHours: number;
  /**
   * Hours a client must have held nothing before it retires: a generic client
   * with no live authority, or a CIMD connector that never held a grant.
   */
  idleHours: number;
};

function graceHours(env: EnvironmentSource, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const hours = Number(raw);
  // A malformed value fails the sweep loudly rather than retiring on a guess.
  if (!Number.isSafeInteger(hours) || hours < 1) throw new ExomemCloudConfigurationError([name]);
  return hours;
}

function loadOAuthClientRetirementGrace(
  env: EnvironmentSource = process.env
): OAuthClientRetirementGrace {
  return {
    // Twice the longest metadata lifetime (CIMD_MAX_TTL_SECONDS, 7 days), so a
    // connector that lapses for a week finds its own row. A retired connector
    // revives itself on its next authorization while its partition has a free
    // slot, so a shorter grace costs little; a longer one holds slots longer.
    lapsedConnectorHours: graceHours(
      env,
      "EXOMEM_OAUTH_LAPSED_CONNECTOR_GRACE_HOURS",
      DEFAULT_LAPSED_CONNECTOR_GRACE_HOURS
    ),
    // Keeps a registration whose person is still connecting (consent pending,
    // account being admitted, reconnecting after a disconnect) for a day. Too
    // short strands a returning generic app until it registers again; too long
    // keeps an abandoned registration's slot that long. A nearly full generic partition does not
    // wait for it: the sweep retires its oldest unused clients first.
    idleHours: graceHours(
      env,
      "EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS",
      DEFAULT_IDLE_CLIENT_GRACE_HOURS
    ),
  };
}

export type OAuthStatePruneResult = {
  /** CIMD clients whose metadata expired, disabled by this sweep. */
  disabledCimd: number;
  /** Clients retired by this sweep, per partition. */
  retired: { autoRegistered: number; generic: number; unusedGeneric: number };
  /**
   * The app sign-out notice lane's counts; `null` when that lane failed —
   * reported, never silently zero. (notify-owner-of-app-signout)
   */
  signouts: { candidates: number; emailed: number } | null;
  /**
   * Each partition due for its hourly recount: the drift the recount corrected,
   * or `null` when a registration held the partition and the recount waits for
   * the next sweep. The whole value is `null` when the recount lane failed. A
   * non-zero drift means a write bypassed the counter triggers.
   */
  partitionRecounts: Record<string, number | null> | null;
};

// Each run deletes at most this many rows of each credential kind.
const DELETIONS_PER_KIND_PER_SWEEP = 500;

/**
 * Deletes expired and long-consumed authorization transactions, codes and
 * tokens. Each delete is its own statement outside the cohort lock: the rows
 * are already unusable, and holding the lock would block every authorization
 * and refresh while the deletes run. A statement locks rows of one table, or
 * of two in the order every revoker locks them (grants before transactions,
 * families before their access tokens), so a delete and a revocation never
 * wait on each other across tables.
 */
async function deleteExpiredOAuthCredentials(): Promise<void> {
  // Unlink the grants first, which also takes their row locks before any
  // transaction row's, as a revocation does. The delete's ON DELETE SET NULL
  // action then finds nothing left to update.
  const { rows: doomed } = await executeExomemSql`
    /* exomem:prune-unlink-expired-transactions */
    WITH doomed AS (
      SELECT id FROM exomem_oauth_authorization_transactions
      WHERE expires_at <= now() OR consumed_at < now() - interval '1 day'
      ORDER BY expires_at LIMIT ${DELETIONS_PER_KIND_PER_SWEEP}
    ), unlinked AS (
      UPDATE exomem_oauth_grants
      SET authorization_transaction_id = NULL
      WHERE authorization_transaction_id IN (SELECT id FROM doomed)
    )
    SELECT id FROM doomed
  `;
  if (doomed.length > 0) {
    await executeExomemSql`
      /* exomem:prune-expired-transactions */
      DELETE FROM exomem_oauth_authorization_transactions
      WHERE id = ANY(${doomed.map((row) => String(row.id))}::uuid[])
        AND (expires_at <= now() OR consumed_at < now() - interval '1 day')
    `;
  }
  await executeExomemSql`
    /* exomem:prune-expired-codes */
    DELETE FROM exomem_oauth_authorization_codes
    WHERE id IN (
      SELECT id FROM exomem_oauth_authorization_codes
      WHERE expires_at <= now() OR consumed_at < now() - interval '1 day'
      ORDER BY expires_at LIMIT ${DELETIONS_PER_KIND_PER_SWEEP}
    )
  `;
  await executeExomemSql`
    /* exomem:prune-expired-access-tokens */
    DELETE FROM exomem_oauth_access_tokens
    WHERE id IN (
      SELECT id FROM exomem_oauth_access_tokens
      WHERE expires_at <= now() OR revoked_at < now() - interval '1 day'
      ORDER BY expires_at LIMIT ${DELETIONS_PER_KIND_PER_SWEEP}
    )
  `;
  // Rotation lineage stays until its family expires, and for the whole
  // sign-out lookback past the ceiling: an ending falls at or before the
  // ceiling, so every ending the notice lane can still read keeps the tokens
  // it is read from — however the run that should have emailed it went, the
  // cap, the candidate queue or a lane failure. A leaf token goes first, its
  // parent on a later run. Holding the tokens holds the family: the family
  // delete below only takes a tokenless one.
  await executeExomemSql`
    /* exomem:prune-expired-refresh-tokens */
    DELETE FROM exomem_oauth_refresh_tokens
    WHERE id IN (
      SELECT token.id FROM exomem_oauth_refresh_tokens AS token
      JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
      WHERE family.expires_at <= now() - (${SIGNOUT_LOOKBACK_HOURS} * interval '1 hour')
        AND NOT EXISTS (
          SELECT 1 FROM exomem_oauth_refresh_tokens AS child
          WHERE child.parent_refresh_token_id = token.id
        )
      ORDER BY token.expires_at LIMIT ${DELETIONS_PER_KIND_PER_SWEEP}
    )
  `;
  await executeExomemSql`
    /* exomem:prune-expired-token-families */
    DELETE FROM exomem_oauth_token_families
    WHERE id IN (
      SELECT family.id FROM exomem_oauth_token_families AS family
      WHERE family.expires_at <= now()
        AND NOT EXISTS (
          SELECT 1 FROM exomem_oauth_refresh_tokens AS token WHERE token.family_id = family.id
        )
      ORDER BY family.expires_at LIMIT ${DELETIONS_PER_KIND_PER_SWEEP}
    )
  `;
}

/**
 * Recounts each client partition whose counter was last recounted over an hour
 * ago, one partition per statement. A recount scans its partition while a
 * registration there waits, so it runs hourly rather than every sweep; the
 * triggers keep the counters exact between recounts. A partition that a
 * registration holds is skipped until the next sweep.
 */
async function recountDueClientPartitions(): Promise<Record<string, number | null>> {
  const { rows: due } = await executeExomemSql`
    /* exomem:due-oauth-client-partition-recounts */
    SELECT client_partition FROM exomem_oauth_client_partition_bounds
    WHERE recounted_at IS NULL OR recounted_at <= now() - interval '1 hour'
    ORDER BY client_partition
  `;
  const recounted: Record<string, number | null> = {};
  for (const row of due) {
    const partition = String(row.client_partition);
    const { rows } = await executeExomemSql`
      /* exomem:recount-oauth-client-partition */
      SELECT exomem_oauth_client_partition_recount(${partition}) AS drift
    `;
    const drift = rows[0]?.drift;
    if (drift === null || drift === undefined) {
      recounted[partition] = null;
      continue;
    }
    recounted[partition] = Number(drift);
    if (Number(drift) !== 0) {
      console.error(`exomem-oauth: client partition ${partition} counter corrected by ${drift}`);
    }
  }
  return recounted;
}

/** How many slots the generic partition lacks of `GENERIC_PARTITION_FREE_SLOTS`, or 0 when none. */
async function genericPartitionShortfall(sql: ExomemSql): Promise<number> {
  const { rows } = await sql`
    /* exomem:read-generic-partition-room */
    SELECT bound - used AS free
    FROM exomem_oauth_client_partition_bounds
    WHERE client_partition = 'generic' AND used IS NOT NULL
  `;
  // An uncounted partition (`used` NULL) retires nothing; the hourly recount counts it.
  if (!rows[0]) return 0;
  return Math.max(0, GENERIC_PARTITION_FREE_SLOTS - Number(rows[0].free));
}

/**
 * The oldest clients that the sweep may retire to keep `GENERIC_PARTITION_FREE_SLOTS` free in the
 * generic partition, as many as the partition lacks. The partition is the one
 * `exomem_oauth_client_partition_of` defines, so a CIMD client that only the generic lane admitted
 * counts with the dynamically registered ones; a retired CIMD client revives itself on its next
 * authorization. A client qualifies when it holds no live authority, has no grant (the grants
 * table decides, not the `first_granted_at` marker that orders the index) and was last touched
 * before the floor, so a flood replaces rows that carried no one's access.
 *
 * The sweep calls this before it takes the cohort lock, so that the walk costs the people who
 * share that lock nothing. The walk is the unused-client index in `created_at` order, read in
 * batches by keyset. Its `created_at` bound is implied by the `updated_at` one (a row is never
 * touched before it is created) and ends the walk at the floor instead of reading every young row
 * of a flood's first hour. The grant probe is written `NOT (SELECT EXISTS ...)` on purpose: it is
 * an index lookup per row, and a plain `NOT EXISTS` is planned as an anti-join over every unused
 * client, which reads them all before the limit applies. Live authority has no `client_id` index
 * on its tables, so each batch is checked with one set-based read of the view, written as a
 * semi-join (`WHERE EXISTS`) on the batch so that it reads each table once and does not test the
 * ids one by one. A join with `DISTINCT` over the same view was planned as a merge join that sorts
 * every live row, and `client_id = ANY(array)` filters every live row against the whole array when
 * the planner does not fold it into a constant. The
 * loop goes on while the selection is short and candidates remain, up to a bound on batches.
 * `retireUnusedGenericClients` checks the result again under the lock, because it is a read.
 */
export async function selectUnusedGenericClientCandidates(
  sql: ExomemSql = executeExomemSql
): Promise<string[]> {
  const shortfall = await genericPartitionShortfall(sql);
  if (shortfall === 0) return [];
  const batchSize = Math.max(shortfall, UNUSED_GENERIC_CLIENT_MIN_BATCH);
  const selected: string[] = [];
  // The last candidate read, as the text that Postgres prints, because a JS Date keeps
  // milliseconds and `created_at` has microseconds.
  let after: { createdAt: string; id: string } | null = null;
  for (let batch = 0; batch < UNUSED_GENERIC_CLIENT_MAX_BATCHES; batch += 1) {
    const afterCreatedAt: string | null = after?.createdAt ?? null;
    const afterId: string | null = after?.id ?? null;
    const { rows } = await sql`
      /* exomem:select-unused-generic-clients */
      WITH batch AS MATERIALIZED (
        SELECT candidate.id, candidate.created_at, candidate.created_at::text AS created_text
        FROM exomem_oauth_clients AS candidate
        WHERE exomem_oauth_client_partition_of(
                candidate.admission_mode, candidate.auto_registered, candidate.client_platform
              ) = 'generic'
          AND candidate.retired_at IS NULL
          AND candidate.first_granted_at IS NULL
          AND candidate.created_at <= now() - make_interval(secs => ${UNUSED_GENERIC_CLIENT_FLOOR_SECONDS})
          AND candidate.updated_at <= now() - make_interval(secs => ${UNUSED_GENERIC_CLIENT_FLOOR_SECONDS})
          AND (${afterId}::uuid IS NULL
               OR (candidate.created_at >= ${afterCreatedAt}::timestamptz
                   AND (candidate.created_at, candidate.id) > (${afterCreatedAt}::timestamptz, ${afterId}::uuid)))
          AND NOT (
            SELECT EXISTS (
              SELECT 1 FROM exomem_oauth_grants AS oauth_grant
              WHERE oauth_grant.client_id = candidate.id
            )
          )
        ORDER BY candidate.created_at, candidate.id
        LIMIT ${batchSize}
      ), live AS MATERIALIZED (
        SELECT batch.id AS client_id
        FROM batch
        WHERE EXISTS (
          SELECT 1 FROM exomem_oauth_clients_holding_live_authority AS authority
          WHERE authority.client_id = batch.id
        )
      )
      SELECT batch.id, batch.created_text, batch.id IN (SELECT client_id FROM live) AS live
      FROM batch
      ORDER BY batch.created_at, batch.id
    `;
    for (const row of rows) {
      if (!row.live && selected.length < shortfall) selected.push(String(row.id));
    }
    if (selected.length >= shortfall || rows.length < batchSize) break;
    const last: Record<string, unknown> = rows[rows.length - 1]!;
    after = { createdAt: String(last.created_text), id: String(last.id) };
  }
  return selected;
}

/**
 * Retire, oldest first, those of `candidateIds` that still qualify, only as many as the partition
 * still lacks, and return how many it retired. The caller holds the cohort lock exclusively, which
 * is what keeps a client from gaining authority between this check and the retirement. The
 * selection ran without that lock, so every condition of it is checked again here, and the work is
 * bounded by `candidateIds`, at most what the partition lacked when it was read, and not by the
 * number of unused clients. Two forms keep it so. Each id is looked up by primary key in a lateral
 * subquery, because the planner chooses a scan of the whole unused-client index for a plain
 * join (`OFFSET 0` keeps the subquery from being flattened into one), and the grant probe is
 * `NOT (SELECT EXISTS ...)` for the reason `selectUnusedGenericClientCandidates` gives. Live
 * authority is read once for all of `candidateIds`, as a materialized semi-join on `unnest(ids)`
 * as in `selectUnusedGenericClientCandidates`, and not probed per id: no live-authority table but
 * the grants has a `client_id` index, so a probe per id would scan the live tokens, families,
 * codes and transactions once for each one.
 */
export async function retireUnusedGenericClients(
  tx: ExomemSql,
  candidateIds: string[]
): Promise<number> {
  if (candidateIds.length === 0) return 0;
  const shortfall = await genericPartitionShortfall(tx);
  if (shortfall === 0) return 0;
  const { rows: stillUnused } = await tx`
    /* exomem:recheck-unused-generic-clients */
    WITH live AS MATERIALIZED (
      SELECT chosen.id AS client_id
      FROM unnest(${candidateIds}::uuid[]) AS chosen(id)
      WHERE EXISTS (
        SELECT 1 FROM exomem_oauth_clients_holding_live_authority AS authority
        WHERE authority.client_id = chosen.id
      )
    )
    SELECT candidate.id
    FROM unnest(${candidateIds}::uuid[]) AS chosen(id)
    CROSS JOIN LATERAL (
      SELECT checked.id, checked.created_at
      FROM exomem_oauth_clients AS checked
      WHERE checked.id = chosen.id
        AND exomem_oauth_client_partition_of(
              checked.admission_mode, checked.auto_registered, checked.client_platform
            ) = 'generic'
        AND checked.retired_at IS NULL
        AND checked.first_granted_at IS NULL
        AND checked.updated_at <= now() - make_interval(secs => ${UNUSED_GENERIC_CLIENT_FLOOR_SECONDS})
        AND NOT (
          SELECT EXISTS (
            SELECT 1 FROM exomem_oauth_grants AS oauth_grant
            WHERE oauth_grant.client_id = checked.id
          )
        )
      OFFSET 0
    ) AS candidate
    WHERE candidate.id NOT IN (SELECT client_id FROM live)
    ORDER BY candidate.created_at
    LIMIT ${shortfall}
  `;
  if (stillUnused.length === 0) return 0;
  const { rows } = await tx`
    /* exomem:retire-unused-generic-clients */
    UPDATE exomem_oauth_clients
    SET enabled = false, retired_at = now(), updated_at = now()
    WHERE id = ANY(${stillUnused.map((row) => String(row.id))}::uuid[])
    RETURNING id
  `;
  return rows.length;
}

/**
 * The scheduled OAuth maintenance sweep: delete expired transactions, codes and
 * tokens, disable CIMD clients whose metadata expired, give back the slots
 * of clients that can no longer be used, keep free slots in the generic
 * partition, recount the partition counters
 * hourly, and tell owners when an app lost its
 * last live token family without their action (notify-owner-of-app-signout).
 * Retirement keeps the row and is
 * refused for any client that still holds live authority
 * (`exomem_oauth_clients_holding_live_authority`).
 */
export async function pruneExpiredOAuthState(
  env: EnvironmentSource = process.env
): Promise<OAuthStatePruneResult> {
  const grace = loadOAuthClientRetirementGrace(env);
  // The notice lane runs before the deletions: prune-expired-token-families
  // removes an expired family in this same run, and an ending that is gone
  // before it is noticed can never email. Its failure is logged and reported
  // as null, never silently counted, and never keeps a client from returning
  // its slot.
  let signouts: OAuthStatePruneResult["signouts"] = null;
  try {
    signouts = await notifyEndedAppSessions();
  } catch {
    console.error("exomem-oauth: app sign-out notice lane failed");
  }
  await deleteExpiredOAuthCredentials();
  // Chosen before the cohort lock: the walk over the unused clients costs the lock's other takers
  // nothing, and the locked transaction rechecks only these.
  const unusedGenericCandidates = await selectUnusedGenericClientCandidates();
  const retired = await withExomemTransaction(async (tx) => {
    // A client without live authority gains some only through a new
    // authorization transaction or a CIMD re-registration, and both take this
    // lock shared. Every later grant, code or token needs a transaction, grant,
    // code or refresh token that the liveness view already lists. Taking the
    // lock exclusively therefore keeps a client from gaining live authority
    // between its liveness check and its retirement.
    await tx`SELECT pg_advisory_xact_lock(hashtext('exomem-hosted-alpha-cohort'))`;
    const disabled = await tx`
      /* exomem:disable-expired-cimd-clients */
      -- The expiry stays as the metadata stated it: the retirement grace counts
      -- from it, and only rows this sweep changes are written. The mode and
      -- retired_at conditions read the unretired partition index, not every
      -- retired row. The mode also excludes the first-party Home client.
      UPDATE exomem_oauth_clients
      SET enabled = false, updated_at = now()
      WHERE admission_mode = 'cimd' AND metadata_expires_at <= now() AND enabled
        AND retired_at IS NULL
      RETURNING id
    `;
    // A disabled auto-registered connector. One that held a grant retires once
    // its metadata has been expired for the lapsed-connector grace. One that
    // never held a grant retires once its last registration is older than the
    // idle grace, so a flood of connector registrations clears in a day. A
    // retired connector revives itself on its next authorization.
    const retiredAutoRegistered = await tx`
      /* exomem:retire-expired-cimd-clients */
      UPDATE exomem_oauth_clients AS client
      SET retired_at = now(), updated_at = now()
      WHERE client.id IN (
        SELECT candidate.id
        FROM exomem_oauth_clients AS candidate
        WHERE candidate.admission_mode = 'cimd'
          AND candidate.auto_registered
          -- The mode and this read the unretired partition index, not every
          -- retired row.
          AND candidate.retired_at IS NULL
          AND NOT candidate.enabled
          AND (
            candidate.metadata_expires_at
              <= now() - make_interval(hours => ${grace.lapsedConnectorHours})
            OR (
              candidate.metadata_fetched_at <= now() - make_interval(hours => ${grace.idleHours})
              AND NOT EXISTS (
                SELECT 1 FROM exomem_oauth_grants AS oauth_grant
                WHERE oauth_grant.client_id = candidate.id
              )
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM exomem_oauth_clients_holding_live_authority AS live
            WHERE live.client_id = candidate.id
          )
        ORDER BY candidate.metadata_expires_at
        LIMIT ${RETIREMENTS_PER_PARTITION_PER_SWEEP}
      )
      RETURNING client.id
    `;
    // A generic client that holds no live authority and has held none within
    // the grace: registered before it, with no grant created, renewed or revoked
    // since. Disabled in the same write. Registration never names an existing
    // id, so nothing revives it.
    const retiredGeneric = await tx`
      /* exomem:retire-idle-generic-clients */
      UPDATE exomem_oauth_clients AS client
      SET enabled = false, retired_at = now(), updated_at = now()
      WHERE client.id IN (
        SELECT candidate.id
        FROM exomem_oauth_clients AS candidate
        WHERE candidate.admission_mode = 'generic'
          AND candidate.retired_at IS NULL
          AND candidate.created_at <= now() - make_interval(hours => ${grace.idleHours})
          AND NOT EXISTS (
            SELECT 1 FROM exomem_oauth_grants AS oauth_grant
            WHERE oauth_grant.client_id = candidate.id
              AND GREATEST(oauth_grant.updated_at, oauth_grant.revoked_at)
                > now() - make_interval(hours => ${grace.idleHours})
          )
          AND NOT EXISTS (
            SELECT 1 FROM exomem_oauth_clients_holding_live_authority AS live
            WHERE live.client_id = candidate.id
          )
        ORDER BY candidate.created_at
        LIMIT ${RETIREMENTS_PER_PARTITION_PER_SWEEP}
      )
      RETURNING client.id
    `;
    // After the idle retirements above, whose slots already count in the partition's counter.
    const unusedGeneric = await retireUnusedGenericClients(tx, unusedGenericCandidates);
    return {
      disabledCimd: disabled.rows.length,
      retired: {
        autoRegistered: retiredAutoRegistered.rows.length,
        generic: retiredGeneric.rows.length,
        unusedGeneric,
      },
    };
  });
  // After the retirement transaction, outside the cohort lock: a recount
  // holds only its partition's counter row.
  let partitionRecounts: OAuthStatePruneResult["partitionRecounts"] = null;
  try {
    partitionRecounts = await recountDueClientPartitions();
  } catch {
    console.error("exomem-oauth: client partition recount lane failed");
  }
  return { ...retired, signouts, partitionRecounts };
}

/** Operator revocation is always fenced to the authoritative owner and tenant. */
export async function revokeOAuthTokenFamilyForOwner(input: {
  ownerUserId: string;
  tenantId: string;
  familyId: string;
}): Promise<boolean> {
  const { rows } = await executeExomemSql`
    /* exomem:revoke-oauth-token-family-for-owner */
    UPDATE exomem_oauth_token_families AS family
    SET revoked_at = COALESCE(family.revoked_at, now()),
        revoked_reason = COALESCE(family.revoked_reason, ${OAUTH_FAMILY_END_REASON.operatorRevoked})
    FROM exomem_oauth_grants AS oauth_grant
    JOIN exomem_tenants AS tenant ON tenant.id = oauth_grant.tenant_id
    WHERE family.id = ${input.familyId}::uuid
      AND oauth_grant.id = family.grant_id
      AND oauth_grant.user_id = ${input.ownerUserId}::uuid
      AND oauth_grant.tenant_id = ${input.tenantId}::uuid
      AND tenant.owner_user_id = oauth_grant.user_id
    RETURNING family.id
  `;
  return rows.length === 1;
}

/** Lock the authoritative tenant, persist the denial, and revoke all OAuth credentials together. */
export async function revokeOAuthAccountForOwnerTenantAtomic(input: {
  ownerUserId: string;
  tenantId: string;
  reason?: Extract<OAuthFamilyEndReason, "operator_revoked" | "lifecycle_deleted">;
}): Promise<number> {
  const reason = input.reason ?? OAUTH_FAMILY_END_REASON.operatorRevoked;
  return withExomemTransaction(async (tx) => {
    const { rows } = await tx`
      /* exomem:revoke-oauth-account-for-owner-tenant */
      WITH owner AS (
        SELECT tenant.id, tenant.owner_user_id
        FROM exomem_tenants AS tenant
        WHERE tenant.id = ${input.tenantId}::uuid
          AND tenant.owner_user_id = ${input.ownerUserId}::uuid
        FOR UPDATE
      ), blocked AS (
        INSERT INTO exomem_oauth_account_blocks (tenant_id, owner_user_id, blocked_reason)
        SELECT id, owner_user_id, ${reason} FROM owner
        ON CONFLICT (tenant_id) DO UPDATE
        SET owner_user_id = EXCLUDED.owner_user_id,
            -- An operator revocation outranks a lifecycle block and is never
            -- downgraded: Cloud admission clears lifecycle blocks, so a ban
            -- left recorded as lifecycle_deleted would be re-admitted.
            blocked_reason = CASE
              WHEN EXCLUDED.blocked_reason = ${OAUTH_FAMILY_END_REASON.operatorRevoked}
                THEN ${OAUTH_FAMILY_END_REASON.operatorRevoked}
              ELSE exomem_oauth_account_blocks.blocked_reason
            END
        RETURNING tenant_id
      ), grants AS (
        UPDATE exomem_oauth_grants AS oauth_grant
        SET revoked_at = COALESCE(oauth_grant.revoked_at, now()), updated_at = now()
        FROM owner
        WHERE oauth_grant.tenant_id = owner.id AND oauth_grant.user_id = owner.owner_user_id
        RETURNING oauth_grant.id, oauth_grant.authorization_transaction_id
      ), codes AS (
        UPDATE exomem_oauth_authorization_codes AS code
        SET consumed_at = COALESCE(code.consumed_at, now())
        WHERE code.grant_id IN (SELECT id FROM grants)
        RETURNING code.id
      ), transactions AS (
        UPDATE exomem_oauth_authorization_transactions AS transaction
        SET consumed_at = COALESCE(transaction.consumed_at, now()), network_digest = NULL
        WHERE transaction.id IN (SELECT authorization_transaction_id FROM grants WHERE authorization_transaction_id IS NOT NULL)
           OR EXISTS (
             SELECT 1 FROM exomem_sessions AS session
             JOIN owner ON owner.id = session.tenant_id AND owner.owner_user_id = session.user_id
             WHERE session.id = transaction.redeemed_session_id
           )
        RETURNING transaction.id
      ), families AS (
        UPDATE exomem_oauth_token_families AS family
        SET revoked_at = COALESCE(family.revoked_at, now()),
            revoked_reason = COALESCE(family.revoked_reason, ${reason})
        WHERE family.grant_id IN (SELECT id FROM grants)
        RETURNING family.id
      ), access AS (
        UPDATE exomem_oauth_access_tokens AS token
        SET revoked_at = COALESCE(token.revoked_at, now())
        WHERE token.grant_id IN (SELECT id FROM grants) OR token.family_id IN (SELECT id FROM families)
        RETURNING token.id
      )
      SELECT (SELECT count(*)::integer FROM families) AS revoked_families
      FROM blocked
    `;
    return Number(rows[0]?.revoked_families ?? 0);
  });
}

/** RFC 7009 requires unknown or another client's credential to be indistinguishable. */
export async function revokeOAuthTokenForClient(input: {
  tokenDigest: Buffer;
  clientId: string;
}): Promise<void> {
  await executeExomemSql`
    /* exomem:revoke-oauth-token-for-client */
    UPDATE exomem_oauth_token_families AS family
    SET revoked_at = COALESCE(family.revoked_at, now()),
        revoked_reason = COALESCE(family.revoked_reason, ${OAUTH_FAMILY_END_REASON.clientRevoked})
    FROM exomem_oauth_clients AS client
    WHERE family.client_id = client.id
      AND client.client_id = ${input.clientId}
      AND (
        EXISTS (
          SELECT 1 FROM exomem_oauth_refresh_tokens AS refresh
          WHERE refresh.family_id = family.id AND refresh.refresh_digest = ${input.tokenDigest}
        )
        OR EXISTS (
          SELECT 1 FROM exomem_oauth_access_tokens AS access
          WHERE access.family_id = family.id AND access.access_digest = ${input.tokenDigest}
        )
      )
  `;
}

export async function issueOAuthTokensFromCodeAtomic(input: {
  codeDigest: Buffer;
  clientId: string;
  redirectUri: string;
  /** Null when the exchange omitted `resource`: the token keeps the code's own. */
  resource: string | null;
  pkceChallenge: string;
  refreshDigest: Buffer;
  accessDigest: Buffer;
  accessExpiresAt: Date;
  sessionPolicy?: OAuthSessionPolicy;
}): Promise<OAuthTokenContext | null> {
  const acceptedResources = loadExomemCloudResource().acceptedResources;
  const cloudReviewersEnabled = cloudReviewerAccessEnabled();
  const { refreshIdleDays, sessionMaxDays } = input.sessionPolicy ?? loadOAuthSessionPolicy();
  return withCohortLock(async (tx) => {
    const tenantLock = await tx`
    SELECT tenant.id
    FROM exomem_tenants AS tenant
    JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.tenant_id = tenant.id
    JOIN exomem_oauth_authorization_codes AS code ON code.grant_id = oauth_grant.id
    WHERE code.code_digest = ${input.codeDigest}
      AND tenant.owner_user_id = oauth_grant.user_id
    FOR UPDATE OF tenant
  `;
    if (!tenantLock.rows[0]) return null;
    const { rows } = await tx`
    /* exomem:oauth-code-exchange */
    WITH consumed_code AS (
      UPDATE exomem_oauth_authorization_codes AS code
      SET consumed_at = now()
      FROM exomem_oauth_grants AS oauth_grant
      JOIN exomem_oauth_clients AS client
        ON client.client_id = ${input.clientId}
       AND client.redirect_uris_digest = digest(convert_to(client.redirect_uris::text, 'utf8'), 'sha256')
      LEFT JOIN exomem_marketplace_reviewer_credentials AS reviewer_credential
        ON reviewer_credential.id = oauth_grant.reviewer_credential_id
       AND reviewer_credential.revoked_at IS NULL
       AND reviewer_credential.expires_at > now()
      JOIN exomem_tenants AS tenant
        ON tenant.id = oauth_grant.tenant_id
       AND tenant.owner_user_id = oauth_grant.user_id
       AND tenant.status IN ('provisioning', 'active') AND tenant.desired_state = 'running'
      JOIN exomem_entitlements AS entitlement
        ON entitlement.tenant_id = tenant.id
       AND entitlement.effective_state IN ('provisioning', 'active', 'grace')
      WHERE code.code_digest = ${input.codeDigest}
        AND code.grant_id = oauth_grant.id
        AND code.client_id = client.id
        AND oauth_grant.client_id = code.client_id
        AND oauth_grant.resource = code.resource
        AND code.candidate_id IS NULL
        AND oauth_grant.candidate_id IS NULL
        AND code.reviewer_credential_id IS NOT DISTINCT FROM oauth_grant.reviewer_credential_id
        AND (oauth_grant.reviewer_credential_id IS NULL OR (
          code.resource = ANY(${[...acceptedResources]}::text[]) AND ${cloudReviewersEnabled}
            AND exomem_cloud_reviewer_authorized(reviewer_credential.id, oauth_grant.tenant_id, oauth_grant.user_id, client.client_platform)
        ))
        AND code.redirect_uri = ${input.redirectUri}
        AND code.resource = ANY(${[...acceptedResources]}::text[])
        AND (${input.resource}::text IS NULL OR code.resource = ${input.resource})
        AND code.pkce_challenge = ${input.pkceChallenge}
        AND code.consumed_at IS NULL
        AND code.expires_at > now()
        AND oauth_grant.revoked_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM exomem_oauth_authorization_transactions AS bootstrap_transaction
          WHERE bootstrap_transaction.id = oauth_grant.authorization_transaction_id
            AND bootstrap_transaction.reviewer_bootstrap_authority_id IS NOT NULL
        )
        AND exomem_oauth_client_admitted(
          client.admission_mode, client.enabled, client.metadata_document_digest,
          client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
          client.cimd_host, client.client_platform, true, now()
        )
        AND (oauth_grant.reviewer_credential_id IS NULL OR reviewer_credential.id IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM exomem_oauth_account_blocks AS block
          WHERE block.tenant_id = tenant.id AND block.owner_user_id = oauth_grant.user_id
        )
      RETURNING code.grant_id, code.client_id, code.resource, code.refresh_allowed,
                code.reviewer_credential_id,
                reviewer_credential.expires_at AS reviewer_expires_at
    ),
    family AS (
      INSERT INTO exomem_oauth_token_families (
        grant_id, client_id, expires_at, reviewer_credential_id
      )
      SELECT grant_id, client_id,
             LEAST(now() + (${sessionMaxDays}::int * interval '1 day'), reviewer_expires_at),
             reviewer_credential_id
      FROM consumed_code
      RETURNING id, grant_id, client_id, expires_at
    ),
    refresh AS (
      INSERT INTO exomem_oauth_refresh_tokens (
        refresh_digest, family_id, expires_at, reviewer_credential_id
      )
      SELECT ${input.refreshDigest}, id,
             LEAST(now() + (${refreshIdleDays}::int * interval '1 day'), family.expires_at),
             consumed_code.reviewer_credential_id
      FROM family
      JOIN consumed_code ON consumed_code.grant_id = family.grant_id
      WHERE consumed_code.refresh_allowed
      RETURNING family_id
    ),
    access AS (
      INSERT INTO exomem_oauth_access_tokens (
        access_digest, grant_id, family_id, client_id, resource, scopes, expires_at,
        reviewer_credential_id
      )
      SELECT ${input.accessDigest}, consumed_code.grant_id, family.id, consumed_code.client_id,
             consumed_code.resource, oauth_grant.scopes,
             LEAST(${input.accessExpiresAt.toISOString()}, family.expires_at),
             consumed_code.reviewer_credential_id
      FROM consumed_code
      JOIN family ON family.grant_id = consumed_code.grant_id
      JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = consumed_code.grant_id
      RETURNING id
    )
    SELECT consumed_code.grant_id, family.id AS family_id, client.client_id,
           consumed_code.resource, oauth_grant.scopes, consumed_code.refresh_allowed,
           (refresh.family_id IS NOT NULL) AS refresh_inserted
    FROM consumed_code
    JOIN family ON family.grant_id = consumed_code.grant_id
    JOIN exomem_oauth_clients AS client ON client.id = consumed_code.client_id
    JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = consumed_code.grant_id
    LEFT JOIN refresh ON refresh.family_id = family.id
    JOIN access ON true
  `;
    const row = rows[0] as
      | {
          grant_id: string;
          family_id: string;
          client_id: string;
          resource: string;
          scopes: string[];
          refresh_allowed: boolean;
          refresh_inserted: boolean;
        }
      | undefined;
    return row
      ? {
          grantId: row.grant_id,
          familyId: row.family_id,
          clientId: row.client_id,
          resource: row.resource,
          scopes: row.scopes,
          refreshAllowed: row.refresh_allowed,
          refreshInserted: row.refresh_inserted,
        }
      : null;
  });
}

/**
 * Spends a refresh token and mints its replacement and a new access token.
 * Each rotation renews the refresh token's idle window, up to the family's
 * ceiling.
 *
 * A spent token presented again by its own client inside the reuse interval is
 * a lost reply or a parallel session on the same stored credential: it gets
 * another pair in the same family, as a sibling of the first replacement, and
 * nothing is revoked. After the interval the presentation is stale: it is
 * refused as `stale` and the family stays live, so sessions holding its other
 * tokens keep working. A spent token mints at most
 * MAX_SPENT_TOKEN_REPLACEMENTS children — a loop guard for a stuck client,
 * not a bound on a thief: each child fans out on its own spend, so only a
 * family or grant revocation ends what a stolen token starts.
 * A different client's presentation never reaches either branch. No earlier
 * token material is kept, so a reused token gets a new pair, never the
 * earlier one back.
 *
 * Every rotation holds the tenant row lock, so two simultaneous presentations
 * of one token run one after the other: the first spends it, the second reuses.
 *
 * A null `resource` means the request named none, which RFC 8707 section 2.2
 * allows on refresh: the rotation keeps the grant's own resource, provided it
 * is still an accepted Cloud resource.
 */
export async function rotateOAuthRefreshTokenAtomic(input: {
  refreshDigest: Buffer;
  replacementRefreshDigest: Buffer;
  accessDigest: Buffer;
  accessExpiresAt: Date;
  clientId: string;
  resource: string | null;
  sessionPolicy?: OAuthSessionPolicy;
}): Promise<OAuthRefreshRotation | null> {
  const acceptedResources = loadExomemCloudResource().acceptedResources;
  const cloudReviewersEnabled = cloudReviewerAccessEnabled();
  const { refreshIdleDays, refreshReuseSeconds } = input.sessionPolicy ?? loadOAuthSessionPolicy();
  return withCohortLock(async (tx) => {
    const tenantLock = await tx`
    SELECT tenant.id
    FROM exomem_oauth_refresh_tokens AS token
    JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
    JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = family.grant_id
    JOIN exomem_oauth_clients AS client ON client.id = family.client_id
    JOIN exomem_tenants AS tenant ON tenant.id = oauth_grant.tenant_id AND tenant.owner_user_id = oauth_grant.user_id
    WHERE token.refresh_digest = ${input.refreshDigest}
      AND client.client_id = ${input.clientId}
      AND oauth_grant.resource = ANY(${[...acceptedResources]}::text[])
      AND (${input.resource}::text IS NULL OR oauth_grant.resource = ${input.resource})
    FOR UPDATE OF tenant
  `;
    if (!tenantLock.rows[0]) return null;
    const { rows } = await tx`
    /* exomem:oauth-refresh-rotate */
    WITH credential AS (
      SELECT token.id, token.consumed_at, token.expires_at, token.family_id, family.grant_id, family.client_id,
             family.revoked_at, family.expires_at AS family_expires_at,
             token.candidate_id, token.reviewer_credential_id
      FROM exomem_oauth_refresh_tokens AS token
      JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
      JOIN exomem_oauth_clients AS client ON client.id = family.client_id
      JOIN exomem_oauth_grants AS oauth_grant
        ON oauth_grant.id = family.grant_id
       AND oauth_grant.resource = ANY(${[...acceptedResources]}::text[])
       AND (${input.resource}::text IS NULL OR oauth_grant.resource = ${input.resource})
      LEFT JOIN exomem_marketplace_reviewer_credentials AS reviewer_credential
        ON reviewer_credential.id = COALESCE(token.reviewer_credential_id, oauth_grant.reviewer_credential_id)
       AND reviewer_credential.revoked_at IS NULL
       AND reviewer_credential.expires_at > now()
      WHERE token.refresh_digest = ${input.refreshDigest}
        AND client.client_id = ${input.clientId}
        AND client.redirect_uris_digest = digest(convert_to(client.redirect_uris::text, 'utf8'), 'sha256')
      FOR UPDATE OF token, family
    ),
    lineage_matches AS (
      SELECT credential.id
      FROM credential
      JOIN exomem_oauth_token_families AS family ON family.id = credential.family_id
      JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = credential.grant_id
      WHERE credential.reviewer_credential_id IS NOT DISTINCT FROM family.reviewer_credential_id
        AND credential.reviewer_credential_id IS NOT DISTINCT FROM oauth_grant.reviewer_credential_id
        AND credential.candidate_id IS NULL
    ),
    current_policy AS (
      SELECT credential.id
      FROM credential
      JOIN lineage_matches ON lineage_matches.id = credential.id
      JOIN exomem_oauth_clients AS client ON client.id = credential.client_id
      JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = credential.grant_id AND oauth_grant.revoked_at IS NULL
      LEFT JOIN exomem_marketplace_reviewer_credentials AS reviewer_credential
        ON reviewer_credential.id = oauth_grant.reviewer_credential_id
       AND reviewer_credential.revoked_at IS NULL
       AND reviewer_credential.expires_at > now()
      JOIN exomem_tenants AS tenant ON tenant.id = oauth_grant.tenant_id
        AND tenant.owner_user_id = oauth_grant.user_id AND tenant.status IN ('provisioning', 'active')
        AND tenant.desired_state = 'running'
      JOIN exomem_entitlements AS entitlement ON entitlement.tenant_id = tenant.id
        AND entitlement.effective_state IN ('provisioning', 'active', 'grace')
      WHERE exomem_oauth_client_admitted(
          client.admission_mode, client.enabled, client.metadata_document_digest,
          client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
          client.cimd_host, client.client_platform, true, now()
        )
        AND (oauth_grant.reviewer_credential_id IS NULL OR reviewer_credential.id IS NOT NULL)
        AND (oauth_grant.reviewer_credential_id IS NULL OR (
          oauth_grant.resource = ANY(${[...acceptedResources]}::text[]) AND ${cloudReviewersEnabled}
            AND exomem_cloud_reviewer_authorized(reviewer_credential.id, oauth_grant.tenant_id, oauth_grant.user_id, client.client_platform)
        ))
        AND NOT EXISTS (
          SELECT 1 FROM exomem_oauth_account_blocks AS block
          WHERE block.tenant_id = tenant.id AND block.owner_user_id = oauth_grant.user_id
        )
    ),
    -- A presentation that waited on the tenant lock can have begun before the one
    -- it waited for, so now() can precede that token's consumed_at. The wall
    -- clock cannot, and with it a zero interval is off. The boundary lives in
    -- exomem_oauth_refresh_reuse_opens_at, shared with the metadata-state read.
    reuse_interval AS (
      SELECT exomem_oauth_refresh_reuse_opens_at(${refreshReuseSeconds}::int) AS opens_at
    ),
    consumed AS (
      UPDATE exomem_oauth_refresh_tokens AS token
      -- The wall clock, so a wait on the tenant lock does not shorten the interval.
      SET consumed_at = clock_timestamp()
      FROM credential
      JOIN current_policy ON current_policy.id = credential.id
      WHERE token.id = credential.id
        AND token.consumed_at IS NULL
        AND token.expires_at > now()
        AND credential.revoked_at IS NULL
        AND credential.family_expires_at > now()
      RETURNING token.id AS token_id, credential.family_id, credential.grant_id, credential.client_id
    ),
    -- The same admission as a first use, for a token spent inside the interval.
    reusable AS (
      SELECT credential.id AS token_id, credential.family_id, credential.grant_id, credential.client_id
      FROM credential
      JOIN current_policy ON current_policy.id = credential.id
      CROSS JOIN reuse_interval
      WHERE credential.consumed_at > reuse_interval.opens_at
        AND credential.expires_at > now()
        AND credential.revoked_at IS NULL
        AND credential.family_expires_at > now()
        -- Loop guard only: past the bound this spent token stops minting
        -- siblings, not because a thief is bounded — only revocation is.
        AND (
          SELECT count(*) FROM exomem_oauth_refresh_tokens AS child
          WHERE child.parent_refresh_token_id = credential.id
        ) < ${MAX_SPENT_TOKEN_REPLACEMENTS}
    ),
    spent AS (
      SELECT token_id, family_id, grant_id, client_id, false AS reused,
             NULL::bigint AS spend_age_seconds
      FROM consumed
      UNION ALL
      SELECT reusable.token_id, reusable.family_id, reusable.grant_id, reusable.client_id,
             true AS reused,
             EXTRACT(EPOCH FROM (clock_timestamp() - credential.consumed_at))::bigint
      FROM reusable
      JOIN credential ON credential.id = reusable.token_id
    ),
    -- The stale branch of the same predicate the old replay revocation used:
    -- same client, spent past the interval, live family and grant. Refused,
    -- never revoked: the family's other tokens keep working.
    stale AS (
      SELECT credential.family_id,
             EXTRACT(EPOCH FROM (clock_timestamp() - credential.consumed_at))::bigint AS spend_age_seconds
      FROM credential
      CROSS JOIN reuse_interval
      JOIN exomem_oauth_grants AS live_grant
        ON live_grant.id = credential.grant_id
       AND live_grant.revoked_at IS NULL
      WHERE credential.consumed_at IS NOT NULL
        AND credential.consumed_at <= reuse_interval.opens_at
        AND credential.revoked_at IS NULL
        AND credential.family_expires_at > now()
    ),
    replacement AS (
      INSERT INTO exomem_oauth_refresh_tokens (
        refresh_digest, family_id, parent_refresh_token_id, expires_at, reviewer_credential_id
      )
      SELECT ${input.replacementRefreshDigest}, spent.family_id, credential.id,
             LEAST(
               now() + (${refreshIdleDays}::int * interval '1 day'),
               family.expires_at,
               reviewer_credential.expires_at
             ),
             credential.reviewer_credential_id
      FROM spent
      JOIN credential ON credential.id = spent.token_id
      JOIN exomem_oauth_token_families AS family ON family.id = spent.family_id
      JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = spent.grant_id
      LEFT JOIN exomem_marketplace_reviewer_credentials AS reviewer_credential
        ON reviewer_credential.id = oauth_grant.reviewer_credential_id
       AND reviewer_credential.revoked_at IS NULL
       AND reviewer_credential.expires_at > now()
      WHERE oauth_grant.reviewer_credential_id IS NULL OR reviewer_credential.id IS NOT NULL
      RETURNING family_id
    ),
    access AS (
      INSERT INTO exomem_oauth_access_tokens (
        access_digest, grant_id, family_id, client_id, resource, scopes, expires_at,
        reviewer_credential_id
      )
      SELECT ${input.accessDigest}, spent.grant_id, spent.family_id,
             spent.client_id, oauth_grant.resource, oauth_grant.scopes,
             LEAST(${input.accessExpiresAt.toISOString()}, family.expires_at),
             credential.reviewer_credential_id
      FROM spent
      JOIN credential ON credential.id = spent.token_id
      JOIN exomem_oauth_token_families AS family ON family.id = spent.family_id
      JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = spent.grant_id
      RETURNING id
    )
    SELECT spent.grant_id, spent.family_id, client.client_id, oauth_grant.resource, oauth_grant.scopes,
           spent.reused AS refresh_reused, spent.spend_age_seconds, false AS stale_refused
    FROM spent
    JOIN replacement ON replacement.family_id = spent.family_id
    JOIN access ON true
    JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = spent.grant_id
    JOIN exomem_oauth_clients AS client ON client.id = spent.client_id
    UNION ALL
    SELECT NULL, stale.family_id, NULL, NULL, NULL, NULL, stale.spend_age_seconds, true
    FROM stale
  `;
    const row = rows[0] as
      | {
          stale_refused: false;
          grant_id: string;
          family_id: string;
          client_id: string;
          resource: string;
          scopes: string[];
          refresh_reused: boolean;
          spend_age_seconds: number | null;
        }
      | { stale_refused: true; family_id: string; spend_age_seconds: number }
      | undefined;
    if (!row) return null;
    if (row.stale_refused) {
      return {
        kind: "stale",
        familyId: row.family_id,
        spendAgeSeconds: Number(row.spend_age_seconds),
      };
    }
    return {
      kind: "issued",
      grantId: row.grant_id,
      familyId: row.family_id,
      clientId: row.client_id,
      resource: row.resource,
      scopes: row.scopes,
      refreshReused: row.refresh_reused,
      ...(row.spend_age_seconds === null
        ? {}
        : { refreshReusedSpendAgeSeconds: Number(row.spend_age_seconds) }),
    };
  });
}
