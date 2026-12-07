/**
 * The assistant apps that an account's last recovery disconnected (decision 7), for Home's card and
 * the recovery email. Its own module: the email outbox reads it, and recovery.ts imports the outbox.
 */

import type { ExomemSql } from "./db";
import { oauthClientDisplayName } from "./oauth-client-identity";

/** At most this many disconnected apps are named; the answer says when there were more. */
const DISCONNECTED_APPS_LISTED = 20;

export type DisconnectedApps = {
  /** The recovery transaction's time. */
  recoveredAt: string;
  /** Each app once, oldest connection first; `name` is null for an app that holds no nameable identity. */
  apps: { name: string | null; connectedAt: string }[];
  /** True when more apps were disconnected than `apps` lists. */
  more: boolean;
};

/**
 * The assistant apps that the account's last recovery disconnected: grants whose revocation time is
 * the recovery's, since both are the recovery transaction's `now()`. Home's own first-party client
 * is no app to connect again. One indexed query, bounded.
 */
export async function appsDisconnectedByRecovery(sql: ExomemSql, tenantId: string): Promise<DisconnectedApps | null> {
  const { rows } = await sql`
    /* exomem:recovery-disconnected-apps */
    SELECT tenant.recovered_at, app.client_name, app.admission_mode, app.client_platform, app.redirect_uri, app.connected_at
    FROM exomem_tenants AS tenant
    LEFT JOIN LATERAL (
      SELECT client.client_name, client.admission_mode, client.client_platform,
             client.redirect_uris->>0 AS redirect_uri, min(oauth_grant.created_at) AS connected_at
      FROM exomem_oauth_grants AS oauth_grant
      JOIN exomem_oauth_clients AS client
        ON client.id = oauth_grant.client_id AND client.admission_mode <> 'first_party'
      WHERE oauth_grant.tenant_id = tenant.id AND oauth_grant.revoked_at = tenant.recovered_at
      GROUP BY client.id
      ORDER BY connected_at, client.id
      LIMIT ${DISCONNECTED_APPS_LISTED + 1}
    ) AS app ON true
    WHERE tenant.id = ${tenantId}::uuid AND tenant.recovered_at IS NOT NULL
    ORDER BY app.connected_at, app.client_name
  `;
  const listed = rows as {
    recovered_at: Date;
    client_name: string | null;
    admission_mode: string | null;
    client_platform: string | null;
    redirect_uri: string | null;
    connected_at: Date | null;
  }[];
  if (listed.length === 0) return null;
  const apps = listed
    .filter((row) => row.connected_at !== null)
    .map((row) => ({ name: appName(row), connectedAt: row.connected_at!.toISOString() }));
  return {
    recoveredAt: listed[0]!.recovered_at.toISOString(),
    apps: apps.slice(0, DISCONNECTED_APPS_LISTED),
    more: apps.length > DISCONNECTED_APPS_LISTED,
  };
}

function appName(row: { client_name: string | null; admission_mode: string | null; client_platform: string | null; redirect_uri: string | null }): string | null {
  try {
    return oauthClientDisplayName(
      { clientName: row.client_name, admissionMode: row.admission_mode ?? "", platform: row.client_platform },
      row.redirect_uri ?? ""
    ).displayName;
  } catch {
    return null;
  }
}
