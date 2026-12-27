/**
 * The rows that say which source account a person connected to their Evermatter Cloud
 * (`connect-listenbrainz-on-cloud`, D1 and D2). The provider's token never reaches this module.
 */
import { createHash } from "node:crypto";
import { createExomemWaitBudget, executeExomemSql, withExomemTransaction } from "./db";
import { generateExternalToken } from "./security";

/** The one provider that Home connects. Its name is the cell's registry key. */
export const SOURCE_PROVIDER = "listenbrainz";

/** 256 random bits as base64url without padding. */
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The gateway waits this long at most before it says that the lookup failed. */
const GATEWAY_LOOKUP_MS = 1_000;

export type SourceConnection = { account: string; expiresAt: Date; expired: boolean };

/** The person's connection that has not ended, run out or not; null for none. */
export async function openSourceConnection(tenantId: string): Promise<SourceConnection | null> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:open-source-connection */
    SELECT account, expires_at, expires_at <= now() AS expired
    FROM exomem_source_connections
    WHERE tenant_id = ${tenantId}::uuid AND provider = ${SOURCE_PROVIDER} AND ended_at IS NULL
  `;
  const row = rows[0] as { account: string; expires_at: Date; expired: boolean } | undefined;
  return row
    ? { account: row.account, expiresAt: new Date(row.expires_at), expired: row.expired }
    : null;
}

export type SourceConnectionOutcome =
  /** `renewed` is true when the row was there before, with its identifier, and only runs longer now. */
  | { kind: "connected"; id: string; expiresAt: Date; renewed: boolean }
  /** Nothing was made: the last connection names another account. */
  | { kind: "question"; previousAccount: string; question: string }
  | { kind: "account_closed" };

/**
 * Names one question, the last connection and the account that the provider answered with, so a
 * yes counts only for the question that the person read.
 */
function questionAbout(lastId: string, account: string): string {
  return createHash("sha256").update(`${lastId}\0${account}`, "utf8").digest("base64url");
}

/** ListenBrainz ignores letter case in account names, so another case is the same account. */
function sameAccount(one: string, other: string): boolean {
  return one.toLowerCase() === other.toLowerCase();
}

/**
 * Connects `account`, the name that the provider answered with. An open connection of the same
 * account runs a year longer and keeps its identifier, so the cell's schedule goes on whatever
 * becomes of the call that follows; the row takes the provider's present spelling. Any other open
 * one ends, and a new one is made. When the last connection, live or ended, names another account,
 * it makes nothing and returns the question until `confirmed` is that question.
 */
export async function connectSource(
  principal: { tenantId: string; userId: string },
  account: string,
  confirmed?: string
): Promise<SourceConnectionOutcome> {
  return withExomemTransaction(async (tx) => {
    // The tenant row orders two requests at once, and a deletion that began refuses both.
    const tenant = await tx`
      /* exomem-cloud:source-connection-lock-tenant */
      SELECT id FROM exomem_tenants
      WHERE id = ${principal.tenantId}::uuid AND owner_user_id = ${principal.userId}::uuid
        AND status NOT IN ('deletion_pending', 'deleted')
      FOR UPDATE
    `;
    if (!tenant.rows[0]) return { kind: "account_closed" };
    const lastRows = await tx`
      SELECT id, account, earlier_account FROM exomem_source_connections
      WHERE tenant_id = ${principal.tenantId}::uuid AND provider = ${SOURCE_PROVIDER}
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `;
    const last = lastRows.rows[0] as
      | { id: string; account: string; earlier_account: string | null }
      | undefined;
    let earlier = last?.earlier_account ?? null;
    if (last && !sameAccount(last.account, account)) {
      const question = questionAbout(last.id, account);
      if (confirmed !== question) {
        return { kind: "question", previousAccount: last.account, question };
      }
      earlier = last.account;
    }
    // The broker keeps an answer, with its end date, for five minutes. So a connection that ran out
    // or is about to gets a new identifier, which no kept answer calls ended.
    const renewed = await tx`
      /* exomem-cloud:renew-source-connection */
      UPDATE exomem_source_connections
      SET expires_at = now() + interval '1 year', account = ${account}
      WHERE id = ${last && sameAccount(last.account, account) ? last.id : null}::uuid
        AND ended_at IS NULL AND expires_at > now() + interval '10 minutes'
      RETURNING id, expires_at
    `;
    const kept = renewed.rows[0] as { id: string; expires_at: Date } | undefined;
    if (kept) {
      return {
        kind: "connected",
        id: kept.id,
        expiresAt: new Date(kept.expires_at),
        renewed: true,
      };
    }
    await tx`
      UPDATE exomem_source_connections SET ended_at = clock_timestamp()
      WHERE tenant_id = ${principal.tenantId}::uuid AND provider = ${SOURCE_PROVIDER}
        AND ended_at IS NULL
    `;
    const made = await tx`
      /* exomem-cloud:make-source-connection */
      INSERT INTO exomem_source_connections
        (identifier, tenant_id, provider, account, earlier_account, expires_at)
      VALUES (${generateExternalToken()}, ${principal.tenantId}::uuid, ${SOURCE_PROVIDER},
              ${account}, ${earlier}, now() + interval '1 year')
      RETURNING id, expires_at
    `;
    const row = made.rows[0] as { id: string; expires_at: Date };
    return {
      kind: "connected",
      id: row.id,
      expiresAt: new Date(row.expires_at),
      renewed: false,
    };
  });
}

/** Ends the person's open connection for good. Ending none is not an error. */
export async function endSourceConnection(tenantId: string): Promise<void> {
  await executeExomemSql`
    /* exomem-cloud:end-source-connection */
    UPDATE exomem_source_connections SET ended_at = clock_timestamp()
    WHERE tenant_id = ${tenantId}::uuid AND provider = ${SOURCE_PROVIDER} AND ended_at IS NULL
  `;
}

/** Removes one connection that the cell refused before it stored anything, so no later question names it. */
export async function discardSourceConnection(tenantId: string, id: string): Promise<void> {
  await executeExomemSql`
    /* exomem-cloud:discard-source-connection */
    DELETE FROM exomem_source_connections WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
  `;
}

/** Runs one read that the gateway waits for. Any failure or a slow database throws. */
export function gatewayLookup<T>(read: () => Promise<T>): Promise<T> {
  const budget = createExomemWaitBudget({
    lockTimeoutMs: 200,
    statementTimeoutMs: 500,
    signal: AbortSignal.timeout(GATEWAY_LOOKUP_MS),
    deadline: performance.now() + GATEWAY_LOOKUP_MS,
  });
  return budget.run(read);
}

/**
 * The identifier of the tenant's live connection for the gateway, or null when there is none.
 * When this throws, the gateway says that it could not tell.
 */
export async function findSourceConnectionIdentifier(tenantId: string): Promise<string | null> {
  const { rows } = await gatewayLookup(
    () => executeExomemSql`
      /* exomem-cloud:gateway-source-connection */
      SELECT identifier FROM exomem_source_connections
      WHERE tenant_id = ${tenantId}::uuid AND provider = ${SOURCE_PROVIDER}
        AND ended_at IS NULL AND expires_at > now()
    `
  );
  return (rows[0] as { identifier: string } | undefined)?.identifier ?? null;
}

export type LiveSourceConnection = {
  provider: string;
  account: string;
  earlierAccount: string | null;
  /** The cell that serves the person now; null while none does. */
  cellId: string | null;
  expiresAt: Date;
};

/** The live connection with this identifier, for the broker; null when it is not live. */
export async function findSourceConnection(
  identifier: string
): Promise<LiveSourceConnection | null> {
  if (!IDENTIFIER_PATTERN.test(identifier)) return null;
  const { rows } = await executeExomemSql`
    /* exomem-cloud:source-connection-lookup */
    SELECT connection.provider, connection.account, connection.earlier_account,
           connection.expires_at, exomem_cloud_active_cell_id(connection.tenant_id) AS cell_id
    FROM exomem_source_connections AS connection
    JOIN exomem_tenants AS tenant ON tenant.id = connection.tenant_id
    WHERE connection.identifier = ${identifier}
      AND connection.ended_at IS NULL AND connection.expires_at > now()
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
  `;
  const row = rows[0] as
    | {
        provider: string;
        account: string;
        earlier_account: string | null;
        expires_at: Date;
        cell_id: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    provider: row.provider,
    account: row.account,
    earlierAccount: row.earlier_account,
    cellId: row.cell_id,
    expiresAt: new Date(row.expires_at),
  };
}
