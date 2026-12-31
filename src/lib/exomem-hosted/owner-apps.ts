/**
 * The apps an owner has connected to their Exomem, and disconnecting one.
 *
 * An app is a grant for the Cloud resource from a client that is not Exomem's
 * own. The list is what Home shows, and the web journey polls it to learn when
 * an app connected: an app whose `lastAuthorizedAt` is later than the first
 * poll's `serverTime` has just joined.
 */

import { validate as validUuid } from "uuid";
import type { OAuthClientDisplayNameSource } from "./client-platforms";
import { loadExomemCloudResource } from "./cloud-config";
import { revokeOwnerOAuthGrant } from "./cloud-consent";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import type { OAuthClientContext } from "./oauth-client-context";
import {
  isLocalOAuthClient,
  isSchemeRedirect,
  oauthClientDisplayName,
  redirectHost,
  type OAuthClientIdentity,
} from "./oauth-client-identity";

export { oauthClientDisplayName, redirectHost, type OAuthClientIdentity };

type OwnerAppSession = {
  /**
   * Whether the app can still reach the Exomem: signed in while a token
   * family under the grant holds a usable credential — an unconsumed,
   * unexpired refresh token, or an unexpired access token for a family
   * issued without refresh — signed out once the last one ended, unknown
   * only when the read gave no answer. A failed or missing read is never
   * signed in.
   */
  state: "signed_in" | "signed_out" | "unknown";
  /** For signed_out: when the last live family ended; null when the grant never held one. */
  since: string | null;
};

export type OwnerApp = {
  id: string;
  displayName: string;
  displayNameSource: OAuthClientDisplayNameSource;
  platform: string | null;
  kind: "web" | "local";
  /** The context the app's calls run in; the journey saves a chosen level to it. */
  context: OAuthClientContext;
  /** Every distinct place the app's registered redirects name (`redirectHost`), loopback included. */
  redirectHosts: string[];
  /** Those of `redirectHosts` that are no host but the scheme of an app on the device. */
  redirectSchemes: string[];
  connectedAt: string;
  lastAuthorizedAt: string;
  /** When the app last reached the Exomem, to within five minutes; null before its first call. */
  lastUsedAt: string | null;
  session: OwnerAppSession;
};

function clientKind(redirectUris: readonly string[]): OwnerApp["kind"] {
  return isLocalOAuthClient(redirectUris) ? "local" : "web";
}

/** The client an authorization request names, for the consent page. */
export async function findOAuthClientIdentity(
  clientId: string
): Promise<OAuthClientIdentity | null> {
  const { rows } = await executeExomemSql`
    /* exomem:find-oauth-client-identity */
    SELECT client.client_name, client.admission_mode, client.client_platform,
           client.cimd_host, client.client_context, client.redirect_uris
    FROM exomem_oauth_clients AS client
    WHERE client.client_id = ${clientId}
  `;
  const row = rows[0] as
    | {
        client_name: string | null;
        admission_mode: string;
        client_platform: string | null;
        cimd_host: string | null;
        client_context: OAuthClientContext;
        redirect_uris: string[];
      }
    | undefined;
  return row
    ? {
        clientName: row.client_name,
        admissionMode: row.admission_mode,
        platform: row.client_platform,
        cimdHost: row.cimd_host,
        clientContext: row.client_context,
        redirectUris: row.redirect_uris,
      }
    : null;
}

type AppRow = {
  id: string;
  created_at: string | Date;
  updated_at: string | Date;
  revoked_at: string | Date | null;
  last_used_at: string | Date | null;
  live_families: number | string | null;
  last_ended_at: string | Date | null;
  client_name: string | null;
  admission_mode: string;
  client_platform: string | null;
  client_context: OAuthClientContext;
  redirect_uris: string[];
};

/**
 * The one rule for which grants are an owner's apps: theirs, for the Cloud
 * resource, from a client that is not first-party. The list shows the live
 * ones; disconnect answers 404 for any id outside this rule.
 */
async function ownerAppRows(
  sql: ExomemSql,
  input: { userId: string; tenantId: string; grantId: string | null }
): Promise<AppRow[]> {
  const acceptedResources = loadExomemCloudResource().acceptedResources;
  const { rows } = await sql`
    /* exomem:owner-app-grants */
    SELECT oauth_grant.id, oauth_grant.created_at, oauth_grant.updated_at, oauth_grant.revoked_at,
           app_use.last_used_at,
           reach.live_families, reach.last_ended_at,
           client.client_name, client.admission_mode, client.client_platform,
           COALESCE(oauth_grant.client_context_override, client.client_context) AS client_context,
           client.redirect_uris
    FROM exomem_oauth_grants AS oauth_grant
    JOIN exomem_tenants AS tenant
      ON tenant.id = oauth_grant.tenant_id AND tenant.owner_user_id = oauth_grant.user_id
    JOIN exomem_oauth_clients AS client ON client.id = oauth_grant.client_id
    LEFT JOIN exomem_oauth_grant_usage AS app_use ON app_use.grant_id = oauth_grant.id
    -- One lateral aggregate per grant row, index-only on
    -- exomem_oauth_families_grant_cover_idx plus one token probe per family:
    -- whether any family can still reach the cell, and when the last live
    -- one ended. A grant that has never held a family gets a zero count and
    -- a null ended-at.
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (
               WHERE family.revoked_at IS NULL AND live.live_until > now()
             )::int AS live_families,
             max(exomem_oauth_family_ended_at(family.revoked_at, live.live_until)) AS last_ended_at
      FROM exomem_oauth_token_families AS family
      CROSS JOIN LATERAL (
        SELECT exomem_oauth_family_live_until(family.id) AS live_until
      ) AS live
      WHERE family.grant_id = oauth_grant.id
    ) AS reach ON true
    WHERE oauth_grant.user_id = ${input.userId}::uuid
      AND oauth_grant.tenant_id = ${input.tenantId}::uuid
      AND oauth_grant.resource = ANY(${[...acceptedResources]}::text[])
      AND client.admission_mode <> 'first_party'
      AND (${input.grantId}::uuid IS NULL OR oauth_grant.id = ${input.grantId}::uuid)
      -- The list reads live grants only, which lets it use the partial index on
      -- live grants. Disconnect by id also sees a revoked grant, so a repeat
      -- disconnect still answers 200.
      AND (${input.grantId}::uuid IS NOT NULL OR oauth_grant.revoked_at IS NULL)
    ORDER BY oauth_grant.updated_at DESC, oauth_grant.id
  `;
  return rows as AppRow[];
}

/**
 * The reachability the row's family aggregate gives. The mapping is total:
 * a positive live count is signed in, zero is signed out (since the last
 * ended-at, or with no date when the grant never held a family), and any
 * count the read did not produce — null, absent, not a number — is unknown,
 * never signed in.
 */
function appSession(row: Pick<AppRow, "live_families" | "last_ended_at">): OwnerAppSession {
  const live = row.live_families === null ? NaN : Number(row.live_families);
  if (!Number.isFinite(live) || live < 0) return { state: "unknown", since: null };
  if (live > 0) return { state: "signed_in", since: null };
  const ended = row.last_ended_at === null ? null : new Date(row.last_ended_at);
  return {
    state: "signed_out",
    since: ended !== null && !Number.isNaN(ended.getTime()) ? ended.toISOString() : null,
  };
}

/**
 * The owner's connected apps, newest authorization first, and the database
 * time read just before the list. A grant stamped after `serverTime` is newer
 * than this read.
 */
export async function listOwnerApps(owner: {
  userId: string;
  tenantId: string;
}): Promise<{ serverTime: string; apps: OwnerApp[] }> {
  const clock = await executeExomemSql`SELECT now() AS server_time`;
  const serverTime = new Date(clock.rows[0]!.server_time as string | Date).toISOString();
  const rows = await ownerAppRows(executeExomemSql, { ...owner, grantId: null });
  const apps = rows.map(
    (row): OwnerApp => ({
      id: String(row.id),
      ...oauthClientDisplayName(
        {
          clientName: row.client_name,
          admissionMode: row.admission_mode,
          platform: row.client_platform,
        },
        row.redirect_uris[0]!
      ),
      platform: row.client_platform,
      kind: clientKind(row.redirect_uris),
      context: row.client_context,
      redirectHosts: [...new Set(row.redirect_uris.map(redirectHost))],
      redirectSchemes: [...new Set(row.redirect_uris.filter(isSchemeRedirect).map(redirectHost))],
      connectedAt: new Date(row.created_at).toISOString(),
      lastAuthorizedAt: new Date(row.updated_at).toISOString(),
      lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at).toISOString(),
      session: appSession(row),
    })
  );
  return { serverTime, apps };
}

/**
 * Sets the engagement context of one of the owner's apps, which every reader
 * of `client_context` then follows for that grant. False when the id is not a
 * live grant the list could show: a revoked grant is a disconnect, not an app.
 * The choice sits on the grant, because the client row is shared by every
 * tenant's grant to it; `client_context` on the client stays the
 * registration-derived default. The grant's `updated_at` is its last
 * authorization stamp, which orders the list and feeds joinedSince and the
 * retirement sweep, so a preference change must not touch it.
 */
export async function setOwnerAppContext(input: {
  userId: string;
  tenantId: string;
  appId: string;
  context: OAuthClientContext;
}): Promise<boolean> {
  if (!validUuid(input.appId)) return false;
  return withExomemTransaction(async (tx) => {
    const [app] = await ownerAppRows(tx, {
      userId: input.userId,
      tenantId: input.tenantId,
      grantId: input.appId,
    });
    if (!app || app.revoked_at !== null) return false;
    // A disconnect can commit between the read above and this write; the
    // revoked_at condition keeps it from writing onto the disconnected grant.
    const updated = await tx`
      /* exomem:set-owner-app-context */
      UPDATE exomem_oauth_grants AS oauth_grant
      SET client_context_override = ${input.context}
      WHERE oauth_grant.id = ${app.id}::uuid
        AND oauth_grant.revoked_at IS NULL
      RETURNING oauth_grant.id
    `;
    return updated.rows.length === 1;
  });
}

/**
 * Disconnects one of the owner's apps. False when the id is not one the list
 * could show; true for an app disconnected now or earlier.
 */
export async function disconnectOwnerApp(input: {
  userId: string;
  tenantId: string;
  appId: string;
}): Promise<boolean> {
  // A malformed id cannot name a grant; refusing it here keeps the uuid cast
  // in SQL from turning a typo into a server error.
  if (!validUuid(input.appId)) return false;
  return withExomemTransaction(async (tx) => {
    // Code exchange and refresh rotation lock the tenant first, so a disconnect
    // waits for one in flight and the next one sees the revoked grant.
    const tenant = await tx`
      /* exomem:lock-owner-tenant-for-disconnect */
      SELECT tenant.id FROM exomem_tenants AS tenant
      WHERE tenant.id = ${input.tenantId}::uuid AND tenant.owner_user_id = ${input.userId}::uuid
      FOR UPDATE
    `;
    if (!tenant.rows[0]) return false;
    const [app] = await ownerAppRows(tx, {
      userId: input.userId,
      tenantId: input.tenantId,
      grantId: input.appId,
    });
    if (!app) return false;
    await revokeOwnerOAuthGrant(tx, {
      userId: input.userId,
      tenantId: input.tenantId,
      grantId: app.id,
    });
    return true;
  });
}
