import { NextResponse } from "next/server";
import { resolveCloudOwnerPrincipal } from "./cloud-owner-principal";
import { moveCookies } from "./cookie-path-move";
import { executeExomemSql as sql, withExomemTransaction } from "./db";
import { exomemErrors } from "./errors";
import { accessErrorResponse, newRequestId, readBoundedJsonRequest } from "./http";
import { clientAddressKey, EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import { constantTimeSecretEqual, generateExternalToken, tokenDigest } from "./security";
import {
  cookieValue,
  mintMagicLinkChallenge,
  mintSessionMaterial,
  validatePublicAccessRequest,
} from "./sessions";
import {
  ACCESS_LOG_CHALLENGE_COOKIE,
  ACCESS_LOG_SESSION_COOKIE,
  API_PREFIX,
  apiPrefixOf,
  clearRenamedCookie,
  renamedValue,
  setRenamedCookie,
} from "./renamed-cookies";

// The log's cookies go only to its own routes, under the API prefix the request came in on.
const LOG_PATH = "/cloud/access-log";
const LEGACY_LOG_PATH = `${API_PREFIX.legacy}${LOG_PATH}`;

export function accessLogEnabled(): boolean {
  return process.env.EXOMEM_CLOUD_ACCESS_LOG_ENABLED === "true";
}
function positiveConfig(name: string): number {
  const value = Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} is required`);
  return value;
}
function expiry(): Date {
  return new Date(Date.now() + positiveConfig("EXOMEM_ACCESS_LOG_RETENTION_DAYS") * 86400_000);
}
async function rateLimit(request: Request): Promise<void> {
  if (
    !(await takeExomemRateLimit(
      EXOMEM_RATE_LIMITS.adminPreAuthMutationIp,
      clientAddressKey(request) ?? "unknown"
    ))
  )
    throw exomemErrors.rateLimited();
}
export async function pruneAccessLogAuth() {
  const challenges = await sql`DELETE FROM exomem_cloud_access_challenges WHERE challenge_digest IN
    (SELECT challenge_digest FROM exomem_cloud_access_challenges WHERE expires_at<=now() LIMIT 100)`;
  const sessions = await sql`DELETE FROM exomem_cloud_access_sessions WHERE id IN
    (SELECT id FROM exomem_cloud_access_sessions WHERE expires_at<=now() OR revoked_at IS NOT NULL LIMIT 100)`;
  const grants = await sql`DELETE FROM exomem_cloud_access_grants WHERE id IN
    (SELECT id FROM exomem_cloud_access_grants WHERE expires_at<=now() OR revoked_at IS NOT NULL LIMIT 100)`;
  return {
    challenges: challenges.rowCount ?? 0,
    sessions: sessions.rowCount ?? 0,
    grants: grants.rowCount ?? 0,
  };
}

/**
 * Mint while ordinary owner authority exists; deletion never depends on saving this code. The locked
 * session row makes the code precede the session's end, or refuses it. The tenant row comes first, as
 * in a change of the sign-in factors, so the two cannot deadlock. Its lock also puts two codes made
 * at once one after the other.
 *
 * A new code ends the earlier codes for the same log, and the log sessions they opened. That is how an owner
 * takes back a code that someone else may have seen.
 */
export async function issueLogRecovery(
  owner: { userId: string; tenantId: string; sessionId: string },
  cellId: string
) {
  const code = generateExternalToken();
  const expiresAt = expiry();
  const { rows } = await withExomemTransaction(async (tx) => {
    await tx`
      /* exomem:issue-access-log-code-lock */
      SELECT id FROM exomem_tenants WHERE id=${owner.tenantId}::uuid FOR NO KEY UPDATE
    `;
    const issued = await tx`
      /* exomem:issue-access-log-code */
      INSERT INTO exomem_cloud_access_grants(owner_user_id,tenant_id,cell_id,code_digest,expires_at)
      SELECT tenant.owner_user_id,tenant.id,cell.cell_id,${tokenDigest(code)},${expiresAt.toISOString()}::timestamptz
      FROM exomem_tenants tenant JOIN exomem_cloud_cells cell ON cell.tenant_id=tenant.id
      JOIN exomem_sessions session ON session.tenant_id=tenant.id
      WHERE tenant.id=${owner.tenantId}::uuid AND tenant.owner_user_id=${owner.userId}::uuid
        AND tenant.deleted_at IS NULL AND tenant.desired_state<>'deleted'
        AND cell.cell_id=${cellId} AND cell.desired_state<>'deleted'
        AND session.id=${owner.sessionId}::uuid AND session.revoked_at IS NULL
        AND session.expires_at>clock_timestamp()
      FOR SHARE OF session
      RETURNING id
    `;
    if (issued.rows.length)
      await tx`
        /* exomem:end-earlier-access-log-codes */
        UPDATE exomem_cloud_access_grants SET revoked_at=now()
        WHERE tenant_id=${owner.tenantId}::uuid AND cell_id=${cellId}
          AND id<>${String(issued.rows[0].id)}::uuid AND revoked_at IS NULL
      `;
    return issued;
  });
  if (!rows.length) throw exomemErrors.sessionInvalid();
  return { code, expiresAt: expiresAt.toISOString() };
}

async function exchangeLogRecovery(code: string, challenge: string) {
  const codeDigest = tokenDigest(code);
  const challengeDigest = tokenDigest(challenge);
  if (!codeDigest || !challengeDigest) throw exomemErrors.sessionInvalid();
  const material = mintSessionMaterial();
  const { rows } = await withExomemTransaction(async (tx) => {
    const challengeRow = await tx`DELETE FROM exomem_cloud_access_challenges
      WHERE challenge_digest=${challengeDigest} AND expires_at>now() RETURNING challenge_digest`;
    if (!challengeRow.rows.length) throw exomemErrors.sessionInvalid();
    return tx`
      INSERT INTO exomem_cloud_access_sessions(grant_id,session_digest,expires_at)
      SELECT id,${material.sessionDigest},LEAST(expires_at,${material.expiresAt.toISOString()}::timestamptz)
      FROM exomem_cloud_access_grants WHERE code_digest=${codeDigest} AND revoked_at IS NULL AND expires_at>now()
      RETURNING expires_at
    `;
  });
  if (!rows.length) throw exomemErrors.sessionInvalid();
  return { sessionToken: material.sessionToken, expiresAt: new Date(String(rows[0].expires_at)) };
}

async function logScope(
  request: Request
): Promise<{ cellId: string; tenantId: string; restricted: boolean }> {
  const restricted = renamedValue(ACCESS_LOG_SESSION_COOKIE, (name) => cookieValue(request, name));
  if (restricted && !request.headers.has("authorization")) {
    const digest = tokenDigest(restricted);
    const { rows } = await sql`
      SELECT grant_row.cell_id,grant_row.tenant_id FROM exomem_cloud_access_sessions session
      JOIN exomem_cloud_access_grants grant_row ON grant_row.id=session.grant_id
      WHERE session.session_digest=${digest} AND session.revoked_at IS NULL AND session.expires_at>now()
        AND grant_row.revoked_at IS NULL AND grant_row.expires_at>now()
    `;
    // A new code ends the log sessions of the earlier ones. A cookie left from such a session must
    // not keep a signed-in owner out of their own log, so the request goes on to the owner check.
    if (rows.length) {
      const requestedCell = new URL(request.url).searchParams.get("cellId");
      if (requestedCell !== null && requestedCell !== rows[0].cell_id)
        throw exomemErrors.sessionInvalid();
      return {
        cellId: String(rows[0].cell_id),
        tenantId: String(rows[0].tenant_id),
        restricted: true,
      };
    }
  }
  const principal = await resolveCloudOwnerPrincipal(request);
  const requestedCell = new URL(request.url).searchParams.get("cellId");
  const { rows } = await sql`
    SELECT cell.cell_id FROM exomem_cloud_cells cell JOIN exomem_tenants tenant ON tenant.id=cell.tenant_id
    WHERE tenant.id=${principal.tenantId}::uuid AND tenant.owner_user_id=${principal.userId}::uuid
      AND cell.desired_state<>'deleted'
      AND (
        (${requestedCell}::text IS NULL AND cell.cell_id = exomem_cloud_active_cell_id(tenant.id))
        OR (${requestedCell}::text IS NOT NULL AND cell.cell_id=${requestedCell})
      )
    LIMIT 1
  `;
  if (!rows.length) throw exomemErrors.sessionInvalid();
  return { cellId: String(rows[0].cell_id), tenantId: principal.tenantId, restricted: false };
}

/** A page cursor: the decimal key of the last row shown, or null for the first page. */
function keyCursor(url: URL, name: string): string | null {
  const value = url.searchParams.get(name);
  // A decimal database key is a format check, never a classification of human text.
  if (
    value !== null &&
    (!/^[0-9]{1,19}$/.test(value) || BigInt(value) > BigInt("9223372036854775807"))
  )
    throw exomemErrors.invalidRequest();
  return value;
}

export async function readAccessLog(request: Request) {
  const scope = await logScope(request);
  const url = new URL(request.url);
  const before = keyCursor(url, "before");
  const issuedBefore = keyCursor(url, "issuedBefore");
  const windowEnd = new Date();
  const windowStart = new Date(
    windowEnd.getTime() - positiveConfig("EXOMEM_ACCESS_LOG_RETENTION_DAYS") * 86400_000
  );
  const { rows } = await sql`
    SELECT entry.id::text,record.kind,record.source_at,record.provider_at,receipt.received_at,
      record.identity,record.identity_tier,record.action,record.target,record.node,
      record.authentication_method,record.fingerprint,record.fingerprint_kind,record.source_address,record.result,
      CASE WHEN record.kind='node_session' AND record.action='open_session' AND record.session_id IS NOT NULL
        THEN (SELECT min(ending.source_at) FROM exomem_cloud_access_records ending
          WHERE ending.kind='node_session' AND ending.action='close_session'
            AND ending.node=record.node AND ending.boot_id=record.boot_id AND ending.session_id=record.session_id
            AND ending.source_at>=record.source_at) END AS session_end_at
    FROM exomem_cloud_access_entries entry JOIN exomem_cloud_access_records record ON record.id=entry.record_id
    JOIN exomem_cloud_access_receipts receipt ON receipt.id=record.receipt_id
    WHERE entry.cell_id=${scope.cellId} AND record.provider_at>=${windowStart.toISOString()}::timestamptz
      AND (${before}::bigint IS NULL OR entry.id<${before}::bigint)
    ORDER BY entry.id DESC LIMIT 51
  `;
  // What the control plane issued for this cell, from its own database, apart from what the cell
  // sent. A backfilled row with no recorded time stays listed: dropping it would hide an issuance.
  const issued = await sql`
    SELECT id::text,kind,operation_id,issued_at,signed,write_path
    FROM exomem_cloud_issued_entries
    WHERE cell_id=${scope.cellId}
      AND (issued_at IS NULL OR issued_at>=${windowStart.toISOString()}::timestamptz)
      AND (${issuedBefore}::bigint IS NULL OR id<${issuedBefore}::bigint)
    ORDER BY id DESC LIMIT 51
  `;
  const placements = await sql`
    SELECT placement.*,to_jsonb(heartbeat) AS heartbeat FROM exomem_cloud_placements placement
    LEFT JOIN LATERAL (
      SELECT record.source_at,record.provider_at,receipt.received_at
      FROM exomem_cloud_access_records record
      JOIN exomem_cloud_access_receipts receipt ON receipt.id=record.receipt_id
      WHERE record.kind='heartbeat' AND record.node=placement.node
        AND record.source_at<=placement.last_observed_at
      ORDER BY record.source_at DESC LIMIT 1
    ) heartbeat ON true
    WHERE placement.cell_id=${scope.cellId} AND placement.last_observed_at>=${windowStart.toISOString()}::timestamptz
    ORDER BY placement.first_observed_at
  `;
  const placementGaps = await sql`
    WITH observed AS (
      SELECT first_observed_at,
        max(last_observed_at) OVER(ORDER BY first_observed_at,last_observed_at
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end
      FROM exomem_cloud_placements WHERE cell_id=${scope.cellId}
        AND last_observed_at>=${windowStart.toISOString()}::timestamptz
    )
    SELECT previous_end AS start,first_observed_at AS end FROM observed
    WHERE previous_end IS NOT NULL AND first_observed_at>previous_end ORDER BY first_observed_at DESC LIMIT 100
  `;
  const metrics = await sql`
    SELECT DISTINCT ON (record.node,record.target) record.node,record.target,record.result,record.source_at,record.provider_at
    FROM exomem_cloud_access_records record WHERE record.kind='shipper_metric'
      AND EXISTS(SELECT 1 FROM exomem_cloud_placements placement WHERE placement.cell_id=${scope.cellId} AND placement.node=record.node)
    ORDER BY record.node,record.target,record.source_at DESC
  `;
  const pending =
    await sql`SELECT EXISTS(SELECT 1 FROM exomem_cloud_access_receipts WHERE processed_at IS NULL) AS delayed,
      EXISTS(SELECT 1 FROM exomem_cloud_access_receipts WHERE processed_at IS NULL AND error_code='ACCESS_RECORD_INVALID') AS failed`;
  const maxAge = positiveConfig("EXOMEM_ACCESS_RECORD_HEARTBEAT_MAX_AGE_SECONDS");
  const gaps = await sql`
    WITH beats AS (
      SELECT node,source_at,provider_at,lag(source_at) OVER(PARTITION BY node ORDER BY source_at) AS previous
      FROM exomem_cloud_access_records record WHERE kind='heartbeat' AND source_at>=${windowStart.toISOString()}::timestamptz
        AND EXISTS(SELECT 1 FROM exomem_cloud_placements placement WHERE placement.cell_id=${scope.cellId} AND placement.node=record.node)
    )
    SELECT node,previous AS start,source_at AS end,provider_at FROM beats
    WHERE previous IS NOT NULL AND source_at-previous > ${maxAge} * interval '1 second'
      AND EXISTS(SELECT 1 FROM exomem_cloud_placements placement WHERE placement.cell_id=${scope.cellId}
        AND placement.node=beats.node AND placement.first_observed_at<=beats.source_at AND placement.last_observed_at>=beats.previous)
    ORDER BY source_at DESC LIMIT 100
  `;
  const delayed = pending.rows[0]?.delayed === true;
  const nodes = placements.rows.map(
    (
      placement
    ): Record<string, unknown> & { heartbeat: Record<string, unknown> | null; gap: boolean } => {
      const last = placement.heartbeat as Record<string, unknown> | null;
      return {
        ...placement,
        heartbeat: last ?? null,
        gap:
          !last ||
          new Date(String(last.source_at)).getTime() + maxAge * 1000 <
            new Date(String(placement.last_observed_at)).getTime(),
      };
    }
  );
  return {
    cellId: scope.cellId,
    restricted: scope.restricted,
    window: {
      start: windowStart.toISOString(),
      end: windowEnd.toISOString(),
      source: "received_access_record",
    },
    coverage:
      pending.rows[0]?.failed === true
        ? "failed"
        : delayed
          ? "delayed"
          : nodes.some((node) => node.heartbeat)
            ? "partial"
            : "unknown",
    placements: nodes,
    placementGaps: placementGaps.rows,
    shipperMetrics: metrics.rows,
    gaps: gaps.rows,
    entries: rows
      .slice(0, 50)
      .map((row): Record<string, unknown> & { reason: null } => ({ ...row, reason: null })),
    next: rows.length > 50 ? String(rows[49].id) : null,
    issuedSource: "control_database",
    issued: issued.rows.slice(0, 50),
    issuedNext: issued.rows.length > 50 ? String(issued.rows[49].id) : null,
  };
}

/**
 * Moves a log session cookie set under the former prefix, with its session's expiry. The challenge
 * cookie stays: the page spends it in the same click that set it, so none is in flight across a
 * page load.
 */
export async function moveAccessLogCookies(request: Request): Promise<Response> {
  if (!accessLogEnabled()) return new Response(null, { status: 404 });
  try {
    validatePublicAccessRequest(request);
    return await moveCookies(request, [
      {
        renamed: ACCESS_LOG_SESSION_COOKIE,
        legacyPath: LEGACY_LOG_PATH,
        async next(value) {
          const digest = tokenDigest(value);
          if (!digest) return null;
          const { rows } = await sql`
            SELECT expires_at FROM exomem_cloud_access_sessions
            WHERE session_digest=${digest} AND revoked_at IS NULL AND expires_at>now()`;
          if (!rows.length) return null;
          return {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "strict",
            path: `${API_PREFIX.name}${LOG_PATH}`,
            expires: new Date(String(rows[0].expires_at)),
          };
        },
      },
    ]);
  } catch (error) {
    return accessErrorResponse({
      error,
      event: "access.request.denied",
      requestId: newRequestId(),
    });
  }
}

export async function handleAccessLogRequest(
  request: Request,
  action: "read" | "issue" | "challenge" | "recover"
): Promise<Response> {
  if (!accessLogEnabled()) return new Response(null, { status: 404 });
  try {
    if (action === "read")
      return NextResponse.json(await readAccessLog(request), {
        headers: { "cache-control": "no-store" },
      });
    await rateLimit(request);
    await pruneAccessLogAuth();
    if (action === "issue") {
      const principal = await resolveCloudOwnerPrincipal(request);
      // The code opens the log without a sign-in for as long as it lasts, so it is the owner's to
      // make and save, not an app's.
      if (principal.via !== "session") throw exomemErrors.accessLogBrowserRequired();
      const body = (await readBoundedJsonRequest(request, 2048)) as { cellId?: unknown };
      if (typeof body?.cellId !== "string") throw exomemErrors.invalidRequest();
      return NextResponse.json(await issueLogRecovery(principal, body.cellId), {
        headers: { "cache-control": "no-store" },
      });
    }
    if (action === "challenge") {
      validatePublicAccessRequest(request);
      const challenge = mintMagicLinkChallenge();
      await sql`INSERT INTO exomem_cloud_access_challenges(challenge_digest,expires_at) VALUES(${challenge.challengeDigest},${challenge.expiresAt.toISOString()}::timestamptz)`;
      const response = NextResponse.json(
        { challenge: challenge.challengeToken },
        { headers: { "cache-control": "no-store" } }
      );
      setRenamedCookie(
        response,
        ACCESS_LOG_CHALLENGE_COOKIE,
        challenge.challengeToken,
        {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "strict",
          path: `${apiPrefixOf(request)}${LOG_PATH}`,
          expires: challenge.expiresAt,
        },
        LEGACY_LOG_PATH
      );
      return response;
    }
    validatePublicAccessRequest(request);
    const body = (await readBoundedJsonRequest(request, 2048)) as {
      code?: unknown;
      challenge?: unknown;
    };
    const challenge = renamedValue(ACCESS_LOG_CHALLENGE_COOKIE, (name) =>
      cookieValue(request, name)
    );
    if (
      !challenge ||
      typeof body?.challenge !== "string" ||
      !constantTimeSecretEqual(body.challenge, challenge) ||
      typeof body.code !== "string"
    )
      throw exomemErrors.sessionInvalid();
    const session = await exchangeLogRecovery(body.code, challenge);
    const response = NextResponse.json(
      { success: true },
      { headers: { "cache-control": "no-store" } }
    );
    const path = `${apiPrefixOf(request)}${LOG_PATH}`;
    setRenamedCookie(
      response,
      ACCESS_LOG_SESSION_COOKIE,
      session.sessionToken,
      {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        path,
        expires: session.expiresAt,
      },
      LEGACY_LOG_PATH
    );
    clearRenamedCookie(
      response,
      ACCESS_LOG_CHALLENGE_COOKIE,
      { httpOnly: true, path },
      LEGACY_LOG_PATH
    );
    return response;
  } catch (error) {
    return accessErrorResponse({
      error,
      event: "access.request.denied",
      requestId: newRequestId(),
    });
  }
}
