import { cloudIssuerOrigin, type ExomemCloudResource } from "./cloud-config";
import { exomemPublicBaseUrlFromEnv } from "./public-origin";
import { LEGACY_OAUTH_PATH, OAUTH_PATH, type OAuthPath } from "../exomem/oauth-paths";
import {
  advertisedScopes,
  publicScope,
  STORED_READ,
  STORED_WRITE,
  storedScope,
} from "../exomem/oauth-scopes";
import { appOrigins, isCompanyOrigin } from "../exomem/product-site";
import type { OAuthClientContext } from "./oauth-client-context";
import type { OAuthClientIdentity } from "./oauth-client-identity";
/**
 * Exomem Cloud OAuth client admission and exact-resource token binding
 * (design D2, `adopt-exomem-cloud-plain-cells`).
 *
 * Cloud admission is the D2 predicate, exactly:
 *
 *   "For the Cloud MCP resource, an OAuth client SHALL be admitted when it
 *    is enabled, its redirect URI matches its registered digest, and its
 *    CIMD metadata host is approved and fresh. Admission MUST NOT require a
 *    live cohort or a reviewer credential."
 *
 * A token is bound to exactly one resource, and is accepted only where its
 * resource is exactly equal to the resource being served:
 * `exomem_oauth_access_tokens.resource` is a plain text column and every
 * lookup here filters on it exactly.
 */

import { executeExomemSql } from "./db";
import { cloudReviewerAccessEnabled } from "./cloud-reviewer-access-store";
import {
  tenantLockReplyNoticeChanges,
  type TenantLockNoticeChange,
} from "../exomem/tenant-lock-notice-copy";
import type { TenantLockReplyNotice } from "./service-notice-header";
import { tenantLockNoticeHours } from "./tenant-lock-config";
import { tenantLockEnabled } from "./tenant-lock-switch";
import type { TenantLockWaitOperation } from "./tenant-lock-waits";

/**
 * D2's required scope pair, exported for the gateway and the service
 * credential lookup (review R5): a cell sees one fixed non-owner principal and
 * cannot itself enforce a read-only grant, so every credential kind the
 * gateway admits must carry both — and a service credential is stamped with
 * exactly this pair so it passes the identical check.
 */
export const REQUIRED_CLOUD_SCOPES = [STORED_READ, STORED_WRITE] as const;

/**
 * D2's scope rule: "A cell sees one fixed non-owner principal and cannot
 * enforce a read-only grant. A Cloud-resource grant therefore always
 * carries both the read and the write scope: an authorization request that
 * omits scope receives both; a request naming only a subset is refused with
 * invalid_scope." Returns the effective scope string to validate against
 * the ordinary (resource-neutral) `validateAuthorizationRequest`, or `null`
 * to signal invalid_scope. A request naming both, plus anything else
 * (e.g. offline_access), is returned unchanged -- validateAuthorizationRequest
 * still rejects an unsupported scope name on its own.
 */
export function resolveCloudAuthorizationScope(requestedScope: string): string | null {
  const requested = requestedScope.trim();
  if (!requested) return [publicScope(STORED_READ), publicScope(STORED_WRITE)].join(" ");
  // Either spelling counts: a connection authorized before the Evermatter names requests the
  // legacy ones.
  const scopes = new Set(requested.split(" ").filter(Boolean).map(storedScope));
  if (!scopes.has(STORED_READ) || !scopes.has(STORED_WRITE)) return null;
  return requested;
}

export type ApprovedCloudOAuthClient = {
  id: string;
  clientId: string;
  redirectUris: string[];
  admissionMode: "pinned" | "cimd" | "generic";
  /** The operator's own name for a pinned client's platform; null for the others. */
  platform: string | null;
  /** The allowlisted host that serves a CIMD client's metadata document; null for the others. */
  cimdHost: string | null;
};

/**
 * Cloud client admission (D2): enabled, redirect digest match, and — for a
 * self-registering CIMD client — a fresh metadata document served from a
 * host on the operator-curated allowlist. A generic MCP client is admitted
 * while the generic lane is enabled (`exomem_oauth_generic_client_admitted`,
 * admit-generic-mcp-clients). No whole-cohort check, no reviewer-credential
 * branch: Cloud has no cohort or candidate concept.
 */
export async function resolveApprovedCloudOAuthClient(
  clientId: string
): Promise<ApprovedCloudOAuthClient | null> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:resolve-approved-oauth-client */
    SELECT id, client_id, redirect_uris, admission_mode, client_platform, cimd_host
    FROM exomem_oauth_clients AS client
    WHERE client.client_id = ${clientId}
      AND redirect_uris_digest = digest(convert_to(redirect_uris::text, 'utf8'), 'sha256')
      -- The first_party mode is absent: that client gets tokens only from
      -- the server-side mint (cloud-home-mcp.ts), never through a consent.
      AND admission_mode IN ('pinned', 'cimd', 'generic')
      AND exomem_oauth_client_admitted(
        client.admission_mode, client.enabled, client.metadata_document_digest,
        client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
        client.cimd_host, client.client_platform, true, now()
      )
    LIMIT 1
  `;
  const row = rows[0] as
    | {
        id: string;
        client_id: string;
        redirect_uris: string[];
        admission_mode: ApprovedCloudOAuthClient["admissionMode"];
        client_platform: string | null;
        cimd_host: string | null;
      }
    | undefined;
  return row
    ? {
        id: row.id,
        clientId: row.client_id,
        redirectUris: row.redirect_uris,
        admissionMode: row.admission_mode,
        platform: row.client_platform,
        cimdHost: row.cimd_host,
      }
    : null;
}

/** A login family's current authority: what both an access token and a delegated upload resolve to. */
export type ActiveCloudOAuthLogin = {
  familyId: string;
  grantId: string;
  userId: string;
  tenantId: string;
  clientId: string;
  resource: string;
  cellId: string;
  /** The namespace cellctl stored for the cell. NULL: none recorded yet, which the gateway addresses as `exo-cell-<cell id>`. */
  cellNamespace: string | null;
  cellDesiredState: "running" | "read_only" | "stopped" | "deleted";
  rekeyNewCellId?: string | null;
  rekeyRetryAt?: Date | null;
  /** The token's client as stored, from which the gateway names it to the cell. */
  client: OAuthClientIdentity;
  /** The token belongs to the first-party Home client, by its stored admission mode. */
  firstParty: boolean;
  /** The account's waiting sign-in reset, when one exists (add-sign-in-reset D2). */
  reset: { requestedAt: Date; dueAt: Date; closesAt: Date } | null;
  /** The tenant lock's live wait or recent custody change, for the `account` notice. */
  lockNotice?: TenantLockReplyNotice | null;
};

export type ActiveCloudOAuthAccessToken = ActiveCloudOAuthLogin & { scopes: string[] };

/**
 * A download ticket's stored row, which the login lookup requires when the caller
 * holds a ticket (D8). The key is the ticket's own path digest and expiry.
 */
export type CloudDownloadTicketRow = { pathSha256: string; expiresAt: number };

type CloudOAuthSelector =
  | { accessDigest: Buffer }
  | { familyId: string; grantId: string; ticket?: CloudDownloadTicketRow };

/**
 * Looks up a Cloud-resource access token for the gateway (D3 step 4). Joins
 * to the client-admission predicate above and to the principal's non-deleted
 * cell row. Reviewer lineages additionally require matching Cloud credential
 * authority; ordinary NULL lineages retain their existing routing semantics.
 * There is no candidate or assignment authority. The token's stored resource
 * must be one of `acceptedResources` (move-cloud-to-evermatter-hosts D1), so a
 * token minted for the retired Hosted resource never matches here.
 *
 * Returns the cell's `desired_state` rather than gating on it here — D3
 * gates on desired state as a distinct routing decision the gateway makes
 * after authentication succeeds (`running`/`read_only` proxy, anything else
 * is `CELL_NOT_READY`), not as part of "is this token valid".
 *
 * L3: also requires the tenant's own `status` to be outside
 * `deletion_pending`/`deleted` and the owner to be unblocked — the
 * `exomem_cloud_tenant_access_allowed` predicate migration 0088 defines once
 * for this lookup and the service credential lookup (review B1). A confirmed
 * deletion revokes the tenant's OAuth grants only once the Cloud reconcile
 * has deleted its cell row (D4); until then -- or if that reconcile ever
 * fails -- the cell row can still be non-deleted while the account is gone,
 * and this token must not work.
 */
export async function findCloudOAuthAccessToken(
  accessDigest: Buffer,
  acceptedResources: readonly string[]
): Promise<ActiveCloudOAuthAccessToken | null> {
  const row = await findCloudOAuthAuthority({ accessDigest }, acceptedResources);
  return row ? { ...cloudOAuthLogin(row), scopes: row.scopes! } : null;
}

/**
 * Looks up a login family's current authority for a delegated upload
 * (bridge-cloud-agent-uploads). The upload carries no bearer, and the family
 * outlives each short access token, so this applies every predicate of the
 * token lookup above except the token row's own.
 */
export async function findCloudOAuthLogin(
  login: { familyId: string; grantId: string; ticket?: CloudDownloadTicketRow },
  acceptedResources: readonly string[]
): Promise<ActiveCloudOAuthLogin | null> {
  const row = await findCloudOAuthAuthority(login, acceptedResources);
  return row ? cloudOAuthLogin(row) : null;
}

/** A terminal login state must have a matching family row. Failed admission can recover. */
export async function cloudUploadLoginEnded(login: {
  familyId: string;
  grantId: string;
  resource: string;
}): Promise<boolean> {
  const { rows } = await executeExomemSql`
    SELECT EXISTS (
      SELECT 1
      FROM exomem_oauth_token_families AS family
      JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = family.grant_id
      WHERE family.id = ${login.familyId}::uuid
        AND family.grant_id = ${login.grantId}::uuid
        AND oauth_grant.resource = ${login.resource}
        -- Ended is the negation of the live terms that findCloudOAuthAuthority's family and grant
        -- joins require: change both together.
        AND NOT (family.revoked_at IS NULL AND family.expires_at > now() AND oauth_grant.revoked_at IS NULL)
    ) AS ended
  `;
  return rows[0]?.ended === true;
}

type CloudOAuthAuthorityRow = {
  family_id: string;
  grant_id: string;
  user_id: string;
  tenant_id: string;
  client_id: string;
  resource: string;
  scopes: string[] | null;
  cell_id: string;
  cell_namespace: string | null;
  cell_desired_state: "running" | "read_only" | "stopped" | "deleted";
  rekey_new_cell_id: string | null;
  rekey_retry_at: Date | null;
  client_name: string | null;
  admission_mode: string;
  /** The account's waiting sign-in reset, for the `account` notice (add-sign-in-reset D2). */
  reset_requested_at: Date | null;
  reset_due_at: Date | null;
  reset_closes_at: Date | null;
  lock_wait_operation: TenantLockWaitOperation | null;
  lock_wait_requested_at: Date | null;
  lock_wait_due_at: Date | null;
  lock_wait_closes_at: Date | null;
  lock_change: TenantLockNoticeChange | null;
  lock_change_operation: TenantLockWaitOperation | null;
  lock_change_occurred_at: Date | null;
  lock_change_ends_at: Date | null;
  client_platform: string | null;
  cimd_host: string | null;
  client_context: OAuthClientContext;
  redirect_uris: string[];
};

/**
 * One statement for both selectors, so the admission and revocation policy has
 * one copy. Every query here is unnamed and planned with its values, so the
 * unused branch of `token` folds away and the access-digest index still drives
 * an MCP request.
 */
async function findCloudOAuthAuthority(
  selector: CloudOAuthSelector,
  acceptedResources: readonly string[]
): Promise<CloudOAuthAuthorityRow | null> {
  const accessDigest = "accessDigest" in selector ? selector.accessDigest : null;
  const familyId = "familyId" in selector ? selector.familyId : null;
  const grantId = "grantId" in selector ? selector.grantId : null;
  const ticketPathSha256 = "ticket" in selector ? (selector.ticket?.pathSha256 ?? null) : null;
  const ticketExpiresAt = "ticket" in selector ? (selector.ticket?.expiresAt ?? null) : null;
  const lockOn = tenantLockEnabled();
  const noticeHours = lockOn ? tenantLockNoticeHours() : 0;
  const replyChanges = lockOn ? tenantLockReplyNoticeChanges() : [];
  const { rows } = await executeExomemSql`
    /* exomem-cloud:find-oauth-access-token */
    WITH token AS (
      SELECT access.family_id, access.grant_id, access.client_id, access.resource, access.scopes,
             access.reviewer_credential_id, access.candidate_id
      FROM exomem_oauth_access_tokens AS access
      WHERE ${accessDigest}::bytea IS NOT NULL
        AND access.access_digest = ${accessDigest}::bytea
        AND access.revoked_at IS NULL
        AND access.expires_at > now()
      UNION ALL
      -- A delegated upload names its login family; the family row stands in
      -- for the token, and its lineage is checked against the grant below. The
      -- family carries its grant's resource, which the filter below must accept.
      SELECT login.id, login.grant_id, login.client_id,
             (SELECT family_grant.resource FROM exomem_oauth_grants AS family_grant
              WHERE family_grant.id = login.grant_id), NULL::text[],
             login.reviewer_credential_id, login.candidate_id
      FROM exomem_oauth_token_families AS login
      WHERE ${accessDigest}::bytea IS NULL
        AND login.id = ${familyId}::uuid AND login.grant_id = ${grantId}::uuid
    )
    SELECT token.family_id, token.grant_id, oauth_grant.user_id, oauth_grant.tenant_id,
           client.client_id, token.resource, token.scopes,
           cell.cell_id, cell.namespace AS cell_namespace,
           cell.desired_state AS cell_desired_state,
           cell.rekey_new_cell_id, cell.rekey_retry_at,
           client.client_name, client.admission_mode, client.client_platform,
           client.cimd_host,
           -- The owner's choice sits on this grant; the client row holds the
           -- registration-derived default it falls back to.
           COALESCE(oauth_grant.client_context_override, client.client_context) AS client_context,
           client.redirect_uris,
           reset_probe.requested_at AS reset_requested_at,
           reset_probe.due_at AS reset_due_at,
           reset_probe.closes_at AS reset_closes_at,
           lock_wait.operation AS lock_wait_operation,
           lock_wait.requested_at AS lock_wait_requested_at,
           lock_wait.due_at AS lock_wait_due_at,
           lock_wait.closes_at AS lock_wait_closes_at,
           lock_change.change AS lock_change,
           lock_change.operation AS lock_change_operation,
           lock_change.occurred_at AS lock_change_occurred_at,
           lock_change.ends_at AS lock_change_ends_at
    FROM token
    JOIN exomem_oauth_token_families AS family
      ON family.id = token.family_id
     AND family.grant_id = token.grant_id AND family.client_id = token.client_id
     -- cloudUploadLoginEnded negates these live terms and the grant's: change both together.
     AND family.revoked_at IS NULL
     AND family.expires_at > now()
    JOIN exomem_oauth_grants AS oauth_grant
      ON oauth_grant.id = token.grant_id
     AND oauth_grant.client_id = token.client_id AND oauth_grant.resource = token.resource
     AND oauth_grant.revoked_at IS NULL
    JOIN exomem_oauth_clients AS client
      ON client.id = token.client_id
     AND client.enabled = true
     AND client.redirect_uris_digest = digest(convert_to(client.redirect_uris::text, 'utf8'), 'sha256')
     AND (
       -- Only the server-side mint writes a first-party token; this lookup
       -- is the one place that admits the mode.
       client.admission_mode = 'first_party'
       OR exomem_oauth_client_admitted(
         client.admission_mode, client.enabled, client.metadata_document_digest,
         client.metadata_fetched_at, client.metadata_ttl_seconds, client.metadata_expires_at,
         client.cimd_host, client.client_platform, true, now()
       )
     )
    JOIN exomem_cloud_cells AS cell
      ON cell.cell_id = exomem_cloud_active_cell_id(oauth_grant.tenant_id)
    -- The sign-in reset's account notice rides this one statement (add-sign-in-reset D2): a
    -- partial-index probe for the tenant's waiting reset, which an account without one pays once.
    LEFT JOIN LATERAL (
      SELECT reset_row.requested_at, reset_row.due_at, reset_row.closes_at
      FROM exomem_sign_in_resets AS reset_row
      WHERE reset_row.tenant_id = oauth_grant.tenant_id AND reset_row.state = 'waiting'
        AND reset_row.closes_at > now()
      LIMIT 1
    ) AS reset_probe ON true
    -- The tenant lock's notice rides it too: the live wait by its one-live-row index, else the
    -- newest custody change inside the notice window. The window is keyed on time, never on
    -- whether Home dismissed the notice, so a dismissal cannot hide it from the assistant. With
    -- the switch off both probes fold away.
    LEFT JOIN LATERAL (
      SELECT wait_row.operation, wait_row.requested_at, wait_row.due_at, wait_row.closes_at
      FROM exomem_tenant_lock_waits AS wait_row
      WHERE ${lockOn}::boolean AND wait_row.tenant_id = oauth_grant.tenant_id
        AND wait_row.state IN ('waiting', 'matured') AND wait_row.closes_at > now()
      LIMIT 1
    ) AS lock_wait ON true
    LEFT JOIN LATERAL (
      SELECT notice_row.change, notice_row.operation, notice_row.occurred_at,
             notice_row.occurred_at + ${noticeHours} * interval '1 hour' AS ends_at
      FROM exomem_tenant_lock_home_notices AS notice_row
      WHERE ${lockOn}::boolean AND lock_wait.operation IS NULL
        AND notice_row.tenant_id = oauth_grant.tenant_id
        AND notice_row.occurred_at > now() - ${noticeHours} * interval '1 hour'
        AND notice_row.change = ANY(${replyChanges}::text[])
      ORDER BY notice_row.occurred_at DESC
      LIMIT 1
    ) AS lock_change ON true
    WHERE token.resource = ANY(${[...acceptedResources]}::text[])
      AND token.reviewer_credential_id IS NOT DISTINCT FROM family.reviewer_credential_id
      AND token.reviewer_credential_id IS NOT DISTINCT FROM oauth_grant.reviewer_credential_id
      AND token.candidate_id IS NULL AND family.candidate_id IS NULL AND oauth_grant.candidate_id IS NULL
      AND (token.reviewer_credential_id IS NULL OR (
        ${cloudReviewerAccessEnabled()}
        AND exomem_cloud_reviewer_authorized(token.reviewer_credential_id, oauth_grant.tenant_id, oauth_grant.user_id, client.client_platform)
      ))
      -- Review B1 (add-cloud-service-credentials): migration 0088's function
      -- is the one definition of "tenant live, owner unblocked" that this
      -- lookup and the service credential lookup share.
      AND exomem_cloud_tenant_access_allowed(oauth_grant.tenant_id, oauth_grant.user_id)
      -- A download ticket is served only with its stored row (D8). The row is
      -- found by the family, path digest and expiry that the ticket carries, so
      -- this adds one index probe and no round trip. No other caller passes a ticket.
      AND (${ticketPathSha256}::text IS NULL OR EXISTS (
        SELECT 1 FROM exomem_cloud_download_tickets AS stored_ticket
        WHERE stored_ticket.family_id = token.family_id
          AND stored_ticket.path_sha256 = ${ticketPathSha256}::text
          AND stored_ticket.expires_at = to_timestamp(${ticketExpiresAt}::double precision)
          AND stored_ticket.expires_at > now()
      ))
    LIMIT 1
  `;
  return (rows[0] as CloudOAuthAuthorityRow | undefined) ?? null;
}

function cloudOAuthLogin(row: CloudOAuthAuthorityRow): ActiveCloudOAuthLogin {
  return {
    familyId: row.family_id,
    grantId: row.grant_id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    clientId: row.client_id,
    resource: row.resource,
    cellId: row.cell_id,
    cellNamespace: row.cell_namespace,
    cellDesiredState: row.cell_desired_state,
    rekeyNewCellId: row.rekey_new_cell_id,
    rekeyRetryAt: row.rekey_retry_at,
    client: {
      clientName: row.client_name,
      admissionMode: row.admission_mode,
      platform: row.client_platform,
      cimdHost: row.cimd_host,
      clientContext: row.client_context,
      redirectUris: row.redirect_uris,
    },
    firstParty: row.admission_mode === "first_party",
    reset:
      row.reset_requested_at !== null
        ? {
            requestedAt: row.reset_requested_at,
            dueAt: row.reset_due_at!,
            closesAt: row.reset_closes_at!,
          }
        : null,
    lockNotice:
      row.lock_wait_operation !== null
        ? {
            kind: "wait",
            operation: row.lock_wait_operation,
            requestedAt: row.lock_wait_requested_at!,
            dueAt: row.lock_wait_due_at!,
            closesAt: row.lock_wait_closes_at!,
          }
        : row.lock_change !== null
          ? {
              kind: "change",
              change: row.lock_change,
              operation: row.lock_change_operation,
              occurredAt: row.lock_change_occurred_at!,
              endsAt: row.lock_change_ends_at!,
            }
          : null,
  };
}

/** Home shows the day an app was last used, so its time moves at most once in this window. */
export const APP_USE_WINDOW_SECONDS = 300;

/** Records that an app reached its Exomem, for Home's "used today". */
export async function recordCloudAppUse(grantId: string): Promise<void> {
  await executeExomemSql`
    /* exomem-cloud:record-app-use */
    INSERT INTO exomem_oauth_grant_usage AS app_use (grant_id, last_used_at)
    VALUES (${grantId}::uuid, now())
    ON CONFLICT (grant_id) DO UPDATE SET last_used_at = excluded.last_used_at
    WHERE app_use.last_used_at
      < excluded.last_used_at - make_interval(secs => ${APP_USE_WINDOW_SECONDS})
  `;
}

export class CloudPrincipalHasNoCellError extends Error {
  constructor() {
    super("this principal owns no non-deleted Evermatter Cloud cell row");
    this.name = "CloudPrincipalHasNoCellError";
  }
}

/**
 * D2: "A token for the Cloud resource SHALL be issued only to a principal
 * that owns a non-deleted cell row." Intended to be called by whichever
 * Cloud-aware authorization path grants an access token for the Cloud
 * resource, immediately before minting it — a principal is only ever given
 * a cell row by `redeemCloudInviteAtomic` (cloud-admission.ts), so this
 * rejects anyone who reached token issuance without having been admitted.
 */
export async function assertPrincipalOwnsCloudCell(tenantId: string): Promise<void> {
  const { rows } = await executeExomemSql`
    SELECT 1 FROM exomem_cloud_cells WHERE cell_id = exomem_cloud_active_cell_id(${tenantId}::uuid)
    LIMIT 1
  `;
  if (!rows[0]) throw new CloudPrincipalHasNoCellError();
}

/**
 * Security review finding 7: D2's "Cloud-resource tokens are issued, at code
 * exchange and at refresh, only when the principal owns a non-deleted cell
 * row" was not actually enforced there. `issueOAuthTokensFromCodeAtomic` and
 * `rotateOAuthRefreshTokenAtomic` (oauth-store.ts) are the hosted-shared
 * minting queries and know nothing about Cloud cells -- they gate only on
 * `exomem_tenants`/`exomem_entitlements`, which for a Cloud tenant is a
 * mirror of the cell's own desired_state (cloud-lifecycle.ts) and can still
 * read `active`/`running` for a tenant whose cell row was never created (or
 * was hard-deleted) at the moment a code or refresh token is presented.
 *
 * This is the Cloud-specific post-condition the token route applies to
 * their result before ever revealing the minted material to the caller,
 * keyed on the grant id the mint already returned rather than making the
 * route look up a tenant id separately.
 */
export async function assertGrantOwnsCloudCell(grantId: string): Promise<void> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:assert-grant-owns-cell */
    SELECT 1
    FROM exomem_oauth_grants AS oauth_grant
    JOIN exomem_cloud_cells AS cell
      ON cell.cell_id = exomem_cloud_active_cell_id(oauth_grant.tenant_id)
    WHERE oauth_grant.id = ${grantId}::uuid
    LIMIT 1
  `;
  if (!rows[0]) throw new CloudPrincipalHasNoCellError();
}

/**
 * RFC 9728 section 5.1: a 401 names the resource's own metadata document
 * (`<origin>/.well-known/oauth-protected-resource<mcpPath>`, where server.ts
 * serves it) and the scopes to request, so a client reaches the
 * authorization server without probing well-known paths.
 */
export function cloudBearerChallenge(
  config: ExomemCloudResource,
  resource: string = config.mcpUrl
): string {
  const metadata = `${new URL(resource).origin}/.well-known/oauth-protected-resource${config.mcpPath}`;
  const scopes = advertisedScopes(cloudResourceIssuer(resource).path);
  return `Bearer resource_metadata="${metadata}", scope="${scopes.join(" ")}"`;
}

/**
 * The issuer that an MCP resource names: the app origin its host sits under, and the issuer path.
 * A host under the company site keeps the legacy path: its connections hold that issuer and
 * retire with the host (move-cloud-to-evermatter-hosts D2), so moving it would gain nothing.
 */
export function cloudResourceIssuer(resource: string): { origin: string; path: OAuthPath } {
  const base = exomemPublicBaseUrlFromEnv();
  // The gateway's startup check refuses a host under no app origin
  // (validateGatewayEnvironment), so the base is a type-level fallback.
  const origin = cloudIssuerOrigin(resource, appOrigins(base)) ?? base;
  return { origin, path: isCompanyOrigin(origin) ? LEGACY_OAUTH_PATH : OAUTH_PATH };
}
