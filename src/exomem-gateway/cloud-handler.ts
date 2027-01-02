import { cloudBearerChallenge } from "../lib/exomem-hosted/cloud-oauth";
/**
 * Exomem Cloud gateway handler (design D3, `adopt-exomem-cloud-plain-cells`).
 *
 * An authenticated pass-through: it resolves the caller's cell and streams the
 * request straight to it. server.ts mounts it at `EXOMEM_CLOUD_MCP_PATH`.
 */

import { randomUUID, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { fetch as undiciFetch } from "undici";
import {
  asksForSourceRefresh,
  CloudArtifactBodyError,
  cloudArtifactGrant,
  cloudArtifactTransportEnabled,
  cloudToolCall,
  deliversToSoundiiz,
  readCloudArtifactBody,
} from "./cloud-artifacts";
import {
  CALL_SLOT_RETRY_AFTER,
  cloudCallSlot,
  releaseCount,
  resetCloudCallSlotsForTests,
  type CloudCallSlot,
  type GatewayServerSlot,
} from "./cloud-call-slots";
import {
  CLOUD_DISCOVERY_PATH,
  CLOUD_DOWNLOAD_KEY_HEADER,
  CLOUD_DOWNLOAD_PATH,
  CLOUD_ORIGIN_HEADER,
  CLOUD_SESSION_ID_PATTERN,
  CLOUD_UPLOAD_CELL_ANSWER_MAX_BYTES,
  CLOUD_UPLOAD_CELL_REFUSAL_HEADER,
  CLOUD_UPLOAD_PATCH_MAX_BYTES,
  CLOUD_UPLOAD_PATH,
  CLOUD_UPLOAD_ROUTE_HEADER,
  CLOUD_UPLOAD_SESSION_AUTHORITY_ENDED,
  CLOUD_UPLOAD_SESSION_GONE,
  CLOUD_UPLOAD_SESSION_GONE_STATUSES,
  CLOUD_UPLOAD_SESSION_METHODS,
  CLOUD_UPLOAD_SESSION_REFUSAL_HEADER,
  CLOUD_UPLOAD_SESSION_SECRET_HEADER,
  CLOUD_UPLOAD_SESSION_SENDER_METHODS,
  CLOUD_UPLOAD_SESSION_SENDER_PATH,
  CLOUD_UPLOAD_SESSIONS_PATH,
  CLOUD_UPLOAD_STATE_HEADER,
  CLOUD_UPLOAD_TICKET_HEADER,
  CLOUD_UPLOAD_TUS_RELAYED_HEADERS,
  cloudDownloadTicketIn,
  cloudOAuthOrigin,
  cloudUploadEnabled,
  cloudUploadsConfigured,
  parseCloudUploadAuthorization,
  parseCloudUploadSessionSecret,
  sameCloudOrigin,
  signCloudDownloadKey,
  signCloudOriginProof,
  signCloudUploadRoute,
  signCloudUploadSession,
  verifyCloudDownloadTicket,
  verifyCloudUploadRoute,
  verifyCloudUploadSession,
  verifyImportRecipientReply,
  type CloudOAuthOrigin,
  type CloudUploadEnvelopeKind,
  type CloudUploadRoute,
} from "./cloud-origin";
import {
  CELL_REKEYING_CODE,
  isEventStreamContentType,
  readBoundedCellAnswer,
  rekeyingError,
  rekeyingEventStream,
  rekeyReplyBody,
} from "./cloud-rekey-reply";
import { readSoundiizSwitch } from "./cloud-soundiiz-switch";
import { makeUploadPagePass, UPLOAD_PAGE_PASS_HEADER } from "./cloud-upload-page-pass";
import { answerCloudTransferCall, parseCloudTransferCall } from "./cloud-transfer-tools";
import {
  gatewayCloudUpstream,
  holdForCell,
  isCellConnectFailure,
  isCellHeadersTimeout,
  resetCloudHoldForTests,
  type CloudUpstream,
} from "./cloud-upstream";
import { hasForbiddenGatewayHeaders } from "./forbidden-headers";
import {
  deleteRenamed,
  RENAMED_HEADER_CONFLICT,
  readRenamed,
  renamedHeader,
  setRenamed,
  type RenamedHeader,
} from "./renamed-headers";
import {
  CLOUD_IMPORT_RECIPIENT_PATH,
  cloudImportRecipientId,
} from "../lib/exomem/cloud-import-contract";
import { readBoundedBytes, readBoundedJsonRequest } from "../lib/exomem-hosted/bounded-json";
import { createExomemWaitBudget, executeExomemSql } from "../lib/exomem-hosted/db";
import { deriveCloudCellBearer } from "../lib/exomem-hosted/cloud-cell-bearer";
import {
  verifyDownloadTicket,
  type DownloadTicketClaims,
} from "../lib/exomem-hosted/cloud-download-ticket";
import {
  CLOUD_CELL_ID_PATTERN,
  cloudResourceForHost,
  loadExomemCloudConfig,
  soundiizOffered,
  uploadPagePassOffered,
  type ExomemCloudConfig,
} from "../lib/exomem-hosted/cloud-config";
import { gatewaySoundiizIsOn } from "../lib/exomem-hosted/destination-switches";
import { loggedOccurrence } from "../lib/exomem-hosted/logged-occurrence";
import {
  APP_USE_WINDOW_SECONDS,
  cloudResourceIssuer,
  cloudUploadLoginEnded,
  findCloudOAuthAccessToken,
  findCloudOAuthLogin,
  recordCloudAppUse,
  REQUIRED_CLOUD_SCOPES,
  type ActiveCloudOAuthAccessToken,
  type ActiveCloudOAuthLogin,
} from "../lib/exomem-hosted/cloud-oauth";
import {
  findCloudServiceCredential,
  type ActiveCloudServiceCredential,
} from "../lib/exomem-hosted/cloud-service-credentials";
import { SERVICE_CREDENTIAL_PREFIX } from "../lib/exomem-hosted/service-credential-format";
import { issuerUrl, parseBearerAuthorization } from "../lib/exomem-hosted/oauth";
import { advertisedScopes } from "../lib/exomem/oauth-scopes";
import {
  oauthClientDisplayName,
  type OAuthClientIdentity,
} from "../lib/exomem-hosted/oauth-client-identity";
import {
  exomemPublicBaseUrlFromEnv,
  personFacingAppOrigin,
} from "../lib/exomem-hosted/public-origin";
import {
  currentNoticeHeader,
  encodeAccountNoticeHeader,
  encodeTenantLockNoticeHeader,
  NOTICE_HEADER,
  noticeHeaderIsIncident,
} from "../lib/exomem-hosted/service-notice-header";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "../lib/exomem-hosted/rate-limit";
import { controlPlaneKeyFromEnv, digestSecret } from "../lib/exomem-hosted/security";
import { findSourceConnectionIdentifier } from "../lib/exomem-hosted/source-connections";
import { tenantLockEnabled } from "../lib/exomem-hosted/tenant-lock-switch";

const CACHE_HEADERS = { "cache-control": "private, no-store" };
const IMPORT_RECIPIENT_TIMEOUT_MS = 3_000;
const IMPORT_RECIPIENT_MAX_BYTES = 1024;
const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
];
const MCP_PARAMETER_HEADER_PREFIX = "mcp-param-";
// These headers identify the authenticated app to the cell. A cloud cell
// trusts them because its bearer proves the request came from here, so the
// gateway sets them itself: a caller's `x-exomem-*` or `x-evermatter-*` header
// is refused by hasForbiddenGatewayHeaders, and neither name is on the
// forwarding allowlist or starts with MCP_PARAMETER_HEADER_PREFIX.
// Each is a {name, legacy} pair stamped under both spellings, because a cell
// on a release before the rename reads only `x-exomem-*`.
const CELL_CLIENT_NAME_HEADER = renamedHeader("x-exomem-oauth-client");
const CELL_CLIENT_CONTEXT_HEADER = renamedHeader("x-exomem-client-context");
const CELL_APP_ID_HEADER = renamedHeader("x-exomem-app-id");
// The origin a link a person follows names — the product site's while it serves — so the
// cell can name it in the person-facing links its replies carry. Trusted like the headers
// above: set here, refused from callers.
const CELL_APP_ORIGIN_HEADER = renamedHeader("x-exomem-app-origin");
// NOTICE_HEADER names the legacy spelling; the pair stamps its Evermatter twin too.
const CELL_NOTICE_HEADER = renamedHeader(NOTICE_HEADER);
const CELL_ARTIFACT_GRANT_HEADER = renamedHeader("x-exomem-artifact-grant");
// The person's live source connection, for `records.refresh_source` only
// (contracts/cloud-source-connection-v1.json). The cell reads a missing header as `unknown`.
const CELL_SOURCE_CONNECTION_HEADER = renamedHeader("x-exomem-source-connection");
// The operator's service notice (add-exomem-service-notices D3) travels the same way:
// the gateway sets NOTICE_HEADER from its own lookup, and a caller's copy never gets here.
// RFC 9110 section 5.5: a field value this gateway sends is visible ASCII and spaces.
const HEADER_SAFE_VALUE = /^[\x20-\x7e]+$/;
// Security review finding 12: only these three response headers are ever
// relayed back to the caller -- everything else the cell sends (including
// its own cache-control, or anything else it chose to add) is dropped. The
// gateway's own cache-control (CACHE_HEADERS) always wins.
const RELAYED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "mcp-protocol-version"];
// Security review finding 15: refuseUnaddressableCell validates the cell_id -- the shape
// migration 0056 enforces with its CHECK constraint -- again before the value is used in a
// URL or an HMAC, so a data anomaly this join should never allow can't be turned into a
// request against an attacker-shaped hostname or a bearer derived from attacker-shaped input.
// It does the same for the stored namespace of migration 0123.
const CELL_PORT = 8765;
// The handoff's own byte cap plus the cell's multipart allowance; the cell enforces the ticket's limit.
export const MAX_CLOUD_UPLOAD_BODY_BYTES = 100 * 1024 * 1024 + 1024 * 1024;
// Design D6's authenticated discovery body cap (add-cloud-service-credentials).
const MAX_CLOUD_DISCOVERY_BYTES = 64 * 1024;
// The cell's download answer headers the gateway relays, and no others. The
// gateway sets its own cache-control, so the cell's is never on this list.
// A renamed pair reads either spelling and relays both, because a client on a
// release before the rename reads only `x-exomem-*`.
const RELAYED_DOWNLOAD_HEADERS: ReadonlyArray<string | RenamedHeader> = [
  "content-length",
  "content-range",
  "accept-ranges",
  "content-type",
  "content-disposition",
  renamedHeader("x-exomem-sha256"),
  renamedHeader("x-exomem-size"),
];
// How many downloads on a ticket, or upload session requests, one identity has open at once.
const MAX_IDENTITY_STREAMS = 4;
const DEFAULT_MAX_MEDIA_DOWNLOADS = 16;
const DEFAULT_MAX_UPLOAD_SESSIONS = 16;
const MEDIA_POOL_RETRY_AFTER_SECONDS = 30;
// The contract names exactly these three on a session create request.
const CREATE_RELAYED_HEADERS = ["tus-resumable", "upload-length", "upload-metadata"];
// A busy session answer's retry hint: a pool slot frees as a part ends, and the
// identity bucket refills within its one-minute window.
const UPLOAD_SESSION_RETRY_AFTER_SECONDS = 30;
// A part whose body sends nothing this long frees its slot instead of holding it to
// its request's 900-second limit; the client resumes from the cell's offset.
const UPLOAD_PART_IDLE_MS = 60_000;
// A part's content type, the only one a session accepts (the cell's own spelling).
const UPLOAD_PATCH_CONTENT_TYPE = "application/offset+octet-stream";
// The cell refuses our credential with this code; any other 401 means our bearer disagreed.
const CELL_TICKET_REFUSAL = "UPLOAD_HANDOFF_UNAVAILABLE";

export type ConcurrencyPool = { active: number; byIdentity: Map<string, number> };
// A download on a ticket holds its slot until the body ends, up to the server's
// fifteen-minute bound. It counts apart, so a few viewers never refuse every tenant's MCP calls.
const mediaDownloadPool: ConcurrencyPool = { active: 0, byIdentity: new Map() };
// Session parts hold their slot the same way. They count apart
// (add-cloud-upload-sessions D7), so hours of parts never starve MCP calls.
const uploadSessionPool: ConcurrencyPool = { active: 0, byIdentity: new Map() };

/**
 * The most downloads on a ticket this process streams at once, from
 * `EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS` (default 16). An unusable value throws
 * at start, as the server's own in-flight cap does.
 */
export function cloudMediaDownloadLimit(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS?.trim();
  if (!raw) return DEFAULT_MAX_MEDIA_DOWNLOADS;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 128) {
    throw new Error("EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS must be an integer from 1 to 128");
  }
  return limit;
}

/**
 * The most upload session requests this process relays at once,
 * from `EXOMEM_GATEWAY_MAX_UPLOAD_SESSIONS` (default 16). An unusable value
 * throws at start, as the media pool's own cap does.
 */
export function cloudUploadSessionLimit(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.EXOMEM_GATEWAY_MAX_UPLOAD_SESSIONS?.trim();
  if (!raw) return DEFAULT_MAX_UPLOAD_SESSIONS;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 128) {
    throw new Error("EXOMEM_GATEWAY_MAX_UPLOAD_SESSIONS must be an integer from 1 to 128");
  }
  return limit;
}
let appUseLosses = 0;
// When this process last asked to record each grant's use. The table's own
// WHERE holds replicas to one change per window; this map spares a busy app a
// database statement on every request.
const appUseAskedAt = new Map<string, number>();

/** Test-only: clears the module-level counters between tests. */
export function resetCloudGatewayConcurrencyForTests(): void {
  for (const pool of [mediaDownloadPool, uploadSessionPool]) {
    pool.active = 0;
    pool.byIdentity.clear();
  }
  resetCloudCallSlotsForTests();
  appUseLosses = 0;
  appUseAskedAt.clear();
  resetCloudHoldForTests();
}

/**
 * Logs an app's use that the gateway could not record, with the database's
 * error code only, on the first, second, fourth, eighth... loss.
 */
function recordAppUseLoss(error: unknown): void {
  appUseLosses += 1;
  if (loggedOccurrence(appUseLosses)) {
    const code = (error as { code?: unknown } | null)?.code;
    console.warn({
      event: "exomem_cloud_gateway_app_use_unrecorded",
      count: appUseLosses,
      code: typeof code === "string" ? code : null,
    });
  }
}

/**
 * Notes that an app reached its Exomem, for Home's app row: at most once per
 * window from this process, never awaited, its failure only logged.
 */
function noteAppUse(grantId: string, record: typeof recordCloudAppUse): void {
  const now = Date.now();
  const windowMs = APP_USE_WINDOW_SECONDS * 1000;
  if (now - (appUseAskedAt.get(grantId) ?? -Infinity) < windowMs) return;
  for (const [id, askedAt] of appUseAskedAt) {
    if (now - askedAt >= windowMs) appUseAskedAt.delete(id);
  }
  appUseAskedAt.set(grantId, now);
  record(grantId).catch(recordAppUseLoss);
}

export function acquirePoolSlot(
  key: string,
  pool: ConcurrencyPool,
  limit: number,
  limitForIdentity = MAX_IDENTITY_STREAMS
): (() => void) | null {
  if (pool.active >= limit) return null;
  const activeForIdentity = pool.byIdentity.get(key) ?? 0;
  if (activeForIdentity >= limitForIdentity) return null;
  pool.active += 1;
  pool.byIdentity.set(key, activeForIdentity + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pool.active -= 1;
    releaseCount(pool.byIdentity, key);
  };
}

/**
 * Wraps `response`'s body so `release` fires exactly once the relayed
 * stream actually finishes: normal completion, an upstream read error, or
 * the caller cancelling its own read of the response. A response with no
 * body (nothing to stream) releases immediately. The wrapping is a plain
 * pull-through -- it enqueues each chunk as soon as it arrives, so streaming
 * behaviour (task 3.6's "streams the response body rather than buffering
 * it") is unchanged.
 */
function releaseConcurrencyWhenBodyEnds(response: Response, release: () => void): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    release();
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          releaseOnce();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        releaseOnce();
      }
    },
    cancel(reason) {
      releaseOnce();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}

/**
 * The client's name as the apps list shows it. A stored name that a header
 * cannot carry falls back to the next step of the same rule (platform, then
 * redirect host), both of which are ASCII.
 */
function cellClientName(client: OAuthClientIdentity): string | null {
  const [fallbackRedirectUri] = client.redirectUris;
  // Admission requires registered redirects, so an admitted client has one.
  if (fallbackRedirectUri === undefined) return null;
  const shown = oauthClientDisplayName(client, fallbackRedirectUri).displayName;
  if (HEADER_SAFE_VALUE.test(shown)) return shown;
  return oauthClientDisplayName({ ...client, clientName: null }, fallbackRedirectUri).displayName;
}

function errorResponse(status: number, code: string): Response {
  return Response.json({ error: code }, { status, headers: CACHE_HEADERS });
}

/** The answer for a caller who is gone. Only the log and the tests see it. */
function callerLeft(): Response {
  return errorResponse(408, "REQUEST_BODY_UNAVAILABLE");
}

/** Whether the stored state lets this cell take a call. */
function cellServes(access: Pick<ActiveCloudOAuthAccessToken, "cellDesiredState">): boolean {
  return access.cellDesiredState === "running" || access.cellDesiredState === "read_only";
}

/** The answer for a call that got no slot. A rate limit has the same code, and no message. */
function withoutSlot(outcome: "busy" | "left"): Response {
  if (outcome === "left") return callerLeft();
  return Response.json(
    {
      error: "RATE_LIMITED",
      message:
        "The memory is busy with other calls. This call did not run, so you can send it again.",
    },
    { status: 429, headers: { ...CACHE_HEADERS, "retry-after": CALL_SLOT_RETRY_AFTER } }
  );
}

/**
 * Design D4's mark: access the service-credential lookup resolved rather than
 * the OAuth one (add-cloud-service-credentials D2). A resolved service
 * credential is bounded by its `tenant:principal` identity limit, and notes no
 * OAuth app use.
 */
function isServiceCredentialAccess(
  access: ActiveCloudOAuthAccessToken | null
): access is ActiveCloudServiceCredential {
  return access !== null && (access as ActiveCloudServiceCredential).serviceCredential === true;
}

/** D5: a request the hold could not serve tells the client when to try again. */
function cellNotReadyRetryLater(upstream: CloudUpstream): Response {
  return Response.json(
    { error: "CELL_NOT_READY" },
    {
      status: 503,
      headers: { ...CACHE_HEADERS, "retry-after": String(upstream.retryAfterSeconds) },
    }
  );
}

// A cell's namespace is one of two names, each ending in the cell's own id: the pair that migration
// 0123's CHECK admits. A closed pair fixed by that schema, so exact matches replace any pattern.
const CELL_NAMESPACE_PREFIXES = ["exo-cell-", "evm-cell-"] as const;

type CellAddress = Pick<ActiveCloudOAuthLogin, "cellId" | "cellNamespace">;

/** NULL is a cell with no namespace recorded yet, which is addressed by the original name. */
function cellNamespaceOf(cell: CellAddress): string {
  return cell.cellNamespace ?? `${CELL_NAMESPACE_PREFIXES[0]}${cell.cellId}`;
}

/**
 * Refuses a cell whose id or stored namespace has an unexpected shape, before either reaches a URL
 * or an HMAC. Migration 0056's and 0123's CHECKs already guarantee both for every row that can reach
 * the lookups, so this never fires against real data. A bad namespace refuses the request: a fall
 * back to the original name would hide the corrupt value behind a namespace the cell may not be in.
 */
export function refuseUnaddressableCell(cell: CellAddress): Response | null {
  if (!CLOUD_CELL_ID_PATTERN.test(cell.cellId)) {
    console.error({ event: "exomem_cloud_gateway_cell_id_invalid" });
    return errorResponse(500, "CELL_ID_INVALID");
  }
  const namespace = cellNamespaceOf(cell);
  if (!CELL_NAMESPACE_PREFIXES.some((prefix) => namespace === `${prefix}${cell.cellId}`)) {
    // The cell id has passed its own pattern check above, so it is safe to log. The stored value
    // and every secret stay out of the log.
    console.error({ event: "exomem_cloud_gateway_cell_namespace_invalid", cellId: cell.cellId });
    return errorResponse(500, "CELL_NAMESPACE_INVALID");
  }
  return null;
}

function defaultCellOrigin(cell: CellAddress): string {
  return `http://cell.${cellNamespaceOf(cell)}.svc.cluster.local:${CELL_PORT}`;
}

function cellOriginFor(dependencies: CloudGatewayDependencies, cell: CellAddress): string {
  return dependencies.cellOrigin?.(cell.cellId) ?? defaultCellOrigin(cell);
}

// undici's own fetch, so the dispatcher that carries the D5 timeouts is the
// same library version that reads it.
const defaultFetchCell = undiciFetch as unknown as typeof fetch;

function unauthorized(config: ExomemCloudConfig, request: Request): Response {
  const resource = cloudResourceForHost(config, new URL(request.url).host);
  return Response.json(
    { error: "ACCESS_TOKEN_INVALID" },
    {
      status: 401,
      headers: { ...CACHE_HEADERS, "www-authenticate": cloudBearerChallenge(config, resource) },
    }
  );
}

export function buildCloudProtectedResourceMetadata(
  config: Pick<ExomemCloudConfig, "mcpUrl" | "mcpPath" | "acceptedResources">,
  host?: string | null
): Record<string, unknown> {
  const resource = cloudResourceForHost(config, host);
  // Each MCP host names the issuer of the app origin it sits under.
  const issuer = cloudResourceIssuer(resource);
  return {
    resource,
    authorization_servers: [issuerUrl(issuer.origin, issuer.path)],
    bearer_methods_supported: ["header"],
    // Security review finding 2: the Cloud resource document must advertise
    // its scopes too, exactly like the hosted one already does — a client
    // that discovers the resource before the authorization server otherwise
    // never learns it needs both the read and the write scope.
    scopes_supported: advertisedScopes(issuer.path),
  };
}

export type CloudGatewayDependencies = {
  config?: ExomemCloudConfig;
  findAccessToken?: typeof findCloudOAuthAccessToken;
  findServiceCredential?: typeof findCloudServiceCredential;
  findLogin?: typeof findCloudOAuthLogin;
  uploadLoginEnded?: typeof cloudUploadLoginEnded;
  recordAppUse?: typeof recordCloudAppUse;
  takeRateLimit?: typeof takeExomemRateLimit;
  fetchCell?: typeof fetch;
  /** Reaches the Substrate web API for the transfer tools; a test injects its own. */
  fetchControlPlane?: typeof fetch;
  /** The D5 hold and timeouts; the gateway reads them from its environment at start. */
  upstream?: CloudUpstream;
  /** The cell's base URL; a test points it at a stand-in cell. */
  cellOrigin?: (cellId: string) => string;
  findImportServingTarget?: typeof findImportServingTarget;
  /** Set by server.ts, so a request that a pool counts gives back its place in the server. */
  serverSlot?: GatewayServerSlot;
  /** The service-notice header value for a cell, or null; a test injects its own. */
  serviceNoticeHeader?: (cellId: string) => Promise<string | null>;
  /** The identifier of a tenant's live source connection, or null; a test injects its own. */
  findSourceConnection?: (tenantId: string) => Promise<string | null>;
  /** Whether the setting names this cell for Soundiiz; a test injects its own. */
  soundiizOffered?: (cellId: string) => boolean;
  /** Whether the tenant's Soundiiz switch is on; it throws when it cannot tell. */
  soundiizIsOn?: (tenantId: string) => Promise<boolean>;
  /** The key a download ticket's MAC uses; the gateway reads `EXOMEM_CONTROL_PLANE_KEY`. */
  controlPlaneKey?: Buffer;
  /** The media pool's size; the gateway reads `EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS`. */
  maxMediaDownloads?: number;
  /** The upload session pool's size; the gateway reads `EXOMEM_GATEWAY_MAX_UPLOAD_SESSIONS`. */
  maxUploadSessions?: number;
  // How long a session part's body may send nothing before the gateway ends it.
  uploadPartIdleMs?: number;
  /** Whether the setting names this cell for upload links; a test injects its own. */
  uploadPagePassOffered?: (cellId: string) => boolean;
};

type PreparedBody = Awaited<ReturnType<typeof readCloudArtifactBody>>;

/**
 * Review B4: the one place a Cloud route turns the Authorization header into
 * access — bearer parse, D2's prefix dispatch, the refusal and the
 * required-scope check — shared by the MCP, discovery and download routes
 * so the dispatch can never drift between them again.
 *
 * `serviceCredentials` is the route's contract: the MCP and discovery routes
 * admit both credential kinds; the download route keeps its OAuth-only
 * contract, where an `exs_` bearer is refused without touching either lookup.
 * A resolved credential of any kind is bounded by its identity limit, which
 * the caller takes. A bearer that the lookup refused, including an unresolved
 * `exs_`, gets the 401 (D4).
 */
async function authenticateCloudBearer(
  request: Request,
  dependencies: CloudGatewayDependencies,
  config: ExomemCloudConfig,
  admission: { serviceCredentials: boolean }
): Promise<{ access: ActiveCloudOAuthAccessToken; bearer: string } | { response: Response }> {
  const findAccessToken = dependencies.findAccessToken ?? findCloudOAuthAccessToken;
  const findServiceCredential = dependencies.findServiceCredential ?? findCloudServiceCredential;

  const bearer = parseBearerAuthorization(request.headers.get("authorization"));
  const access = bearer
    ? bearer.startsWith(SERVICE_CREDENTIAL_PREFIX)
      ? admission.serviceCredentials
        ? await findServiceCredential(
            digestSecret(bearer),
            cloudResourceForHost(config, new URL(request.url).host)
          )
        : null
      : await findAccessToken(digestSecret(bearer), config.acceptedResources)
    : null;

  // A missing or unresolved bearer always gets the real 401 with its WWW-Authenticate challenge:
  // an MCP client refreshes on it, so no limit on the network address stands in for it. The work
  // it causes is bounded without one: a missing bearer costs no query, a wrong bearer one indexed
  // read, and the bearer's 256-bit space bounds a guess.
  if (!access) return { response: unauthorized(config, request) };
  // Security review finding 2: a cell exposes one fixed non-owner principal
  // and cannot itself enforce a read-only grant, so a credential missing
  // either required scope is refused here, before any cell contact.
  if (!REQUIRED_CLOUD_SCOPES.every((scope) => access.scopes.includes(scope))) {
    return { response: errorResponse(403, "INSUFFICIENT_SCOPE") };
  }
  return { access, bearer: bearer as string };
}

/**
 * D3's pass-through. Every branch below is numbered in the order it runs.
 * D3 lists the same steps with the IP limit before the token lookup; the
 * Home channel's first-party exemption (launch-exomem-cloud-web) moved it.
 */
export async function handleCloudMcpRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const config = dependencies.config ?? loadExomemCloudConfig();
  const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;
  const arrivedAt = Date.now();

  // 1. GET is refused before anything else is even parsed.
  if (request.method === "GET") {
    return new Response(null, { status: 405, headers: { ...CACHE_HEADERS, allow: "POST" } });
  }

  // 2. Forbidden selector headers — the caller may not name a tenant or
  // cell; routing comes only from the authenticated principal (D3 scenario
  // "Caller attempts to select another cell").
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }

  // 3–4. Bearer admission — parse, D2's prefix dispatch, the refusal and the
  // scope check — is the shared helper every Cloud route
  // uses (review B4). This route admits both credential kinds.
  const admitted = await authenticateCloudBearer(request, dependencies, config, {
    serviceCredentials: true,
  });
  if ("response" in admitted) return admitted.response;
  // A caller who left during a wait spends no rate, takes no slot and reaches no cell.
  if (request.signal.aborted) return callerLeft();
  const { bearer } = admitted;
  let { access } = admitted;

  // 5. Identity rate limit and concurrency guard.
  const identityKey = `${access.tenantId}:${access.clientId}`;
  if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.mcpIdentity, identityKey))) {
    return errorResponse(429, "RATE_LIMITED");
  }
  const slot = cloudCallSlot({
    app: identityKey,
    tenantId: access.tenantId,
    signal: request.signal,
    arrivedAt,
    server: dependencies.serverSlot,
  });
  // No body byte is read yet, so a call that waits for its slot holds none of it in memory.
  const outcome = await slot.take();
  if (outcome !== "taken") return withoutSlot(outcome);
  const serve = async (request: Request): Promise<Response> => {
    // The owner may have disconnected the app, or moved the memory, while the call waited.
    if (slot.waited()) {
      const still = await authenticateCloudBearer(request, dependencies, config, {
        serviceCredentials: true,
      });
      if ("response" in still) return still.response;
      if (request.signal.aborted) return callerLeft();
      access = still.access;
    }
    // 5b. The transfer tools are the control plane's, so they are answered
    // here, before the cell's desired-state gate: a held or stopped cell
    // still lets its owner see and control an import or an export. They are
    // OAuth authority — a service credential is never sent to the control
    // plane as one (D2), so it only ever proxies.
    let prepared: PreparedBody | undefined;
    if (
      config.transferToolsEnabled &&
      !isServiceCredentialAccess(access) &&
      request.method === "POST"
    ) {
      const served = await serveTransferTool(
        request,
        access,
        bearer,
        config,
        dependencies.fetchControlPlane ?? fetch
      );
      if ("response" in served) {
        return served.response;
      }
      prepared = served.prepared;
    }
    return proxyToCell(request, access, config, dependencies, slot, prepared);
  };
  try {
    return releaseConcurrencyWhenBodyEnds(await serve(request), slot.release);
  } catch (error) {
    slot.release();
    throw error;
  }
}

/**
 * Reads the body once (the artifact reader's 1 MiB and 5 s bounds) and answers
 * a transfer tool call from the control plane. Any other request returns its
 * prepared body, which the cell path replays instead of reading the stream
 * again. Intercepted calls never reach the cell, so they note no app use.
 */
async function serveTransferTool(
  request: Request,
  access: ActiveCloudOAuthAccessToken,
  bearer: string,
  config: ExomemCloudConfig,
  fetchControlPlane: typeof fetch
): Promise<{ response: Response } | { prepared: PreparedBody }> {
  let prepared: PreparedBody;
  try {
    prepared = await readCloudArtifactBody(request);
  } catch (error) {
    if (error instanceof CloudArtifactBodyError) {
      return { response: errorResponse(error.status, "REQUEST_BODY_UNAVAILABLE") };
    }
    throw error;
  }
  const call = prepared.inspected
    ? parseCloudTransferCall(prepared.inspected, request.headers)
    : null;
  if (!call) return { prepared };
  const answer = await answerCloudTransferCall(call, {
    bearer,
    publicBaseUrl: exomemPublicBaseUrlFromEnv,
    clientContext: access.client.clientContext,
    attachmentsEnabled: cloudArtifactTransportEnabled(config, access.cellId),
    fetchControlPlane,
    signal: request.signal,
  });
  return { response: Response.json(answer, { headers: CACHE_HEADERS }) };
}

/**
 * What the cell learns about the tenant's source connection. A failed lookup has a value of its
 * own, so the cell never tells a person that a connected account is not connected.
 */
async function sourceConnectionValue(
  tenantId: string,
  find: (tenantId: string) => Promise<string | null>
): Promise<string> {
  try {
    const identifier = await find(tenantId);
    return identifier === null ? "none" : `v1.${identifier}`;
  } catch {
    // The error could name the row, so only the event is logged.
    console.warn({ event: "exomem_cloud_gateway_source_connection_unknown" });
    return "unknown";
  }
}

async function proxyToCell(
  request: Request,
  access: ActiveCloudOAuthAccessToken,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies,
  slot: CloudCallSlot,
  prepared?: PreparedBody
): Promise<Response> {
  const fetchCell = dependencies.fetchCell ?? defaultFetchCell;
  const recordAppUse = dependencies.recordAppUse ?? recordCloudAppUse;
  const upstreamSettings = dependencies.upstream ?? gatewayCloudUpstream();
  if (request.method !== "POST" && request.method !== "DELETE") {
    return new Response(null, { status: 405, headers: { ...CACHE_HEADERS, allow: "POST" } });
  }

  // 6. Gate on desired state, not the eventually consistent `ready` column.
  if (access.cellDesiredState !== "running" && access.cellDesiredState !== "read_only") {
    return errorResponse(503, "CELL_NOT_READY");
  }

  // Security review finding 15: validated again here, immediately before the cell is used to
  // build a URL and to derive the HMAC-based cell bearer below.
  const unaddressable = refuseUnaddressableCell(access);
  if (unaddressable) return unaddressable;

  // The request goes to the cell, so the app reached its Exomem: Home's app row
  // says when. Home's own client is not an app. A lost note only leaves that
  // line older, or absent. A service credential has no grant row for the app
  // table to name, so it notes nothing (add-cloud-service-credentials D3).
  if (!access.firstParty && !isServiceCredentialAccess(access)) {
    noteAppUse(access.grantId, recordAppUse);
  }

  // 7. Derive the per-cell bearer (C4).
  const cellBearer = deriveCloudCellBearer(config.cellTokenKey, access.cellId);

  // 8. Stream to the cell per C3: protocol request metadata is preserved
  // for the cell's header/body validation, never used to select its route.
  // Never forward client Authorization, cookies or forwarding headers.
  // Security review finding 12: accept-encoding is
  // always sent as identity upstream, regardless of what the caller sent —
  // the gateway relays the cell's body byte-for-byte and never decodes a
  // compressed one.
  const forwardHeaders = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) forwardHeaders.set(name, value);
  }
  // MCP 2026-07-28 requires intermediaries to preserve annotated parameter
  // headers. Headers validates field names; exclude the empty suffix.
  for (const [name, value] of request.headers) {
    if (
      name.startsWith(MCP_PARAMETER_HEADER_PREFIX) &&
      name.length > MCP_PARAMETER_HEADER_PREFIX.length
    ) {
      forwardHeaders.set(name, value);
    }
  }
  forwardHeaders.set("accept-encoding", "identity");
  forwardHeaders.set("authorization", `Bearer ${cellBearer}`);
  forwardHeaders.set("x-request-id", randomUUID());
  // Set from the token's stored client, never from the request; set() and
  // delete() also clear any copy that reached these headers some other way.
  // Review R4: a service credential is named by its stored principal — the
  // same value the origin proof carries as client — never a request value.
  const clientName = isServiceCredentialAccess(access)
    ? access.clientId
    : cellClientName(access.client);
  if (clientName === null) deleteRenamed(forwardHeaders, CELL_CLIENT_NAME_HEADER);
  else setRenamed(forwardHeaders, CELL_CLIENT_NAME_HEADER, clientName);
  setRenamed(forwardHeaders, CELL_CLIENT_CONTEXT_HEADER, access.client.clientContext);
  setRenamed(forwardHeaders, CELL_APP_ID_HEADER, access.grantId);
  setRenamed(
    forwardHeaders,
    CELL_APP_ORIGIN_HEADER,
    personFacingAppOrigin(exomemPublicBaseUrlFromEnv())
  );
  // The notice is a courtesy to the person: a lookup that fails must not fail their request,
  // so any error sends the request on without the header. Set or deleted, never a caller's copy.
  // An active incident goes first; the account notice (waiting sign-in reset) goes ahead of
  // maintenance and of nothing else (add-sign-in-reset D-F). A service credential, which is no
  // person's assistant, carries no `account` notice. The account notice rides the token's own
  // probe, so it is composed outside the operator lookup: an error there never drops it.
  // The tenant lock's notice goes ahead of a sign-in reset's: the reset cannot start while the
  // lock is on, so the two meet only for a reset started before the lock was turned on.
  const noticeAt = new Date();
  const accountNotice = isServiceCredentialAccess(access)
    ? null
    : ((access.lockNotice ? encodeTenantLockNoticeHeader(access.lockNotice, noticeAt) : null) ??
      (access.reset ? encodeAccountNoticeHeader(access.reset, noticeAt) : null));
  let serviceNotice: string | null = null;
  try {
    const operatorHeader = await (dependencies.serviceNoticeHeader ?? currentNoticeHeader)(
      access.cellId
    );
    serviceNotice =
      operatorHeader !== null && noticeHeaderIsIncident(operatorHeader)
        ? operatorHeader
        : (accountNotice ?? operatorHeader);
  } catch {
    serviceNotice = accountNotice;
  }
  if (request.signal.aborted) return callerLeft();
  if (serviceNotice === null) deleteRenamed(forwardHeaders, CELL_NOTICE_HEADER);
  else setRenamed(forwardHeaders, CELL_NOTICE_HEADER, serviceNotice);
  // Every body goes through the one capped reader: the gateway must see whether a call refreshes a
  // connected source, and with the hold on (D5) a held request can be sent again. A body over the
  // cap streams as before, is never held and has no source connection header.
  const holdOn = upstreamSettings.holdBudgetMs > 0;
  const inspectArtifacts = Boolean(
    config.artifactSigningKey && cloudArtifactTransportEnabled(config, access.cellId)
  );
  let read = prepared;
  if (request.method === "POST" && !read) {
    try {
      read = await readCloudArtifactBody(request);
    } catch (error) {
      if (error instanceof CloudArtifactBodyError) {
        return errorResponse(error.status, "REQUEST_BODY_UNAVAILABLE");
      }
      throw error;
    }
  }
  const body: BodyInit | null | undefined =
    request.method === "DELETE" ? undefined : read ? read.body : request.body;
  // Looked up once, before the first attempt: a held request keeps the value it started with.
  // Without the header the cell answers that it could not check.
  if (request.method === "POST" && read?.inspected && asksForSourceRefresh(read.inspected)) {
    setRenamed(
      forwardHeaders,
      CELL_SOURCE_CONNECTION_HEADER,
      await sourceConnectionValue(
        access.tenantId,
        dependencies.findSourceConnection ?? findSourceConnectionIdentifier
      )
    );
    if (request.signal.aborted) return callerLeft();
  } else {
    deleteRenamed(forwardHeaders, CELL_SOURCE_CONNECTION_HEADER);
  }
  // Parsed once, so the switch below and the signature read the same call. Without a grant the cell
  // answers that sending is not available, as for a cell that the setting does not name.
  const call =
    inspectArtifacts && request.method === "POST" && read?.inspected
      ? cloudToolCall(read.inspected)
      : null;
  const asksForSoundiiz =
    call !== null &&
    deliversToSoundiiz(call) &&
    (dependencies.soundiizOffered ?? soundiizOffered)(access.cellId);
  let soundiizOn = false;
  // contain-cloud-controller-compromise D1: with the signing key set, every cell learns which
  // login sent this request. Only a cell selected for uploads also gets the route capsule that
  // its upload handoff carries (bridge-cloud-agent-uploads) and the key that makes its download
  // tickets (fetch-cloud-originals-with-a-ticket). The proofs and a file grant live 60 s (an
  // acquire grant and the key 15 min), so they are signed before each connect attempt: a hold
  // can outlast them, and a retry with expired proofs reads as bearer-only.
  const signProofs = async () => {
    const key = config.artifactSigningKey;
    if (!key) return;
    // Review B2: a service credential cannot redeem the upload handoff at
    // the control plane, so it is never signed the route capsule — its call
    // carries the origin proof alone, like a cell not selected for uploads.
    // It never gets the download ticket key either.
    const signsForUploads =
      cloudUploadEnabled(config, access.cellId) && !isServiceCredentialAccess(access);
    try {
      setRenamed(
        forwardHeaders,
        CLOUD_ORIGIN_HEADER,
        await signCloudOriginProof(access, key, { purpose: "mcp" })
      );
      if (signsForUploads) {
        setRenamed(
          forwardHeaders,
          CLOUD_UPLOAD_ROUTE_HEADER,
          await signCloudUploadRoute(access, key)
        );
      }
    } catch {
      // Without the proof the cell counts the request as bearer-only, and an upload cell
      // reports uploads unavailable; the MCP request itself proceeds.
      deleteRenamed(forwardHeaders, CLOUD_ORIGIN_HEADER);
      deleteRenamed(forwardHeaders, CLOUD_UPLOAD_ROUTE_HEADER);
      console.warn({ event: "exomem_cloud_gateway_upload_origin_unsigned" });
    }
    if (signsForUploads) {
      // Made apart from the proofs above: a failure here costs the agent its download
      // ticket and nothing else (fetch-cloud-originals-with-a-ticket D2).
      try {
        forwardHeaders.set(CLOUD_DOWNLOAD_KEY_HEADER, signCloudDownloadKey(access, key));
      } catch {
        forwardHeaders.delete(CLOUD_DOWNLOAD_KEY_HEADER);
        console.warn({ event: "exomem_cloud_gateway_download_key_unsigned" });
      }
      // A failure costs the agent its upload links and nothing else. A client's own copy of the
      // header never gets here, because only listed request headers are forwarded.
      if ((dependencies.uploadPagePassOffered ?? uploadPagePassOffered)(access.cellId)) {
        try {
          forwardHeaders.set(UPLOAD_PAGE_PASS_HEADER, makeUploadPagePass(access, key));
        } catch {
          forwardHeaders.delete(UPLOAD_PAGE_PASS_HEADER);
          console.warn({ event: "exomem_cloud_gateway_upload_page_pass_unsigned" });
        }
      }
    }
    if (inspectArtifacts && request.method === "POST") {
      const grant = call ? cloudArtifactGrant(call, access.cellId, key, soundiizOn) : null;
      if (grant) setRenamed(forwardHeaders, CELL_ARTIFACT_GRANT_HEADER, grant);
      else deleteRenamed(forwardHeaders, CELL_ARTIFACT_GRANT_HEADER);
    }
  };

  const holdable = holdOn && (request.method === "DELETE" || read?.inspected !== undefined);

  const origin = new URL(cellOriginFor(dependencies, access));
  let deadline: number | undefined;
  let upstream: Response;
  while (true) {
    // Read before each attempt, so that turning it off also stops a call that is held.
    if (asksForSoundiiz) {
      const held = await readSoundiizSwitch(
        call,
        access.tenantId,
        dependencies.soundiizIsOn ?? gatewaySoundiizIsOn
      );
      if (request.signal.aborted) return callerLeft();
      if (!held.on && held.answer) return Response.json(held.answer, { headers: CACHE_HEADERS });
      soundiizOn = held.on;
    }
    await signProofs();
    if (request.signal.aborted) return callerLeft();
    try {
      upstream = await fetchCell(new URL("/mcp", origin).toString(), {
        method: request.method,
        headers: forwardHeaders,
        body,
        duplex: "half",
        // The bearer and origin proof belong to this cell: a redirect is never followed.
        redirect: "manual",
        signal: request.signal,
        dispatcher: upstreamSettings.dispatcher,
      } as RequestInit);
      break;
    } catch (error) {
      if (isCellHeadersTimeout(error)) return errorResponse(504, "CELL_TIMEOUT");
      // Only a connection that never opened is retried: a request the cell
      // may have read could run twice.
      if (!holdable || !isCellConnectFailure(error) || request.signal.aborted) {
        return errorResponse(503, "CELL_NOT_READY");
      }
      deadline ??= Date.now() + upstreamSettings.holdBudgetMs;
      const outcome = await holdForCell({
        origin,
        tenantId: access.tenantId,
        upstream: upstreamSettings,
        deadline,
        signal: request.signal,
        inflight: slot,
      });
      if (outcome === "busy") return withoutSlot(outcome);
      if (outcome !== "accepted") return cellNotReadyRetryLater(upstreamSettings);
      // During the hold the login may have ended, or its memory may have moved or stopped. The
      // attempt is bound to the cell it began with, so the caller sends it again instead.
      const still = await authenticateCloudBearer(request, dependencies, config, {
        serviceCredentials: true,
      });
      if ("response" in still) return still.response;
      if (still.access.cellId !== access.cellId || !cellServes(still.access)) {
        return cellNotReadyRetryLater(upstreamSettings);
      }
    }
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  if (upstream.status === 401) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_AUTH_MISMATCH");
  }

  // Security review finding 12: only the allowlisted response headers are
  // relayed; everything else the cell sent (including its own cache-control)
  // is dropped in favour of the gateway's own.
  const relayedHeaders = new Headers(CACHE_HEADERS);
  for (const name of RELAYED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) relayedHeaders.set(name, value);
  }

  // Task 5.19: only the cell knows which calls write, so a marked cell's answer is read for its
  // typed read-only refusal, which becomes the re-key reply. The marker requires a retry time.
  const retryAt = access.rekeyRetryAt?.toISOString();
  if (
    tenantLockEnabled() &&
    access.rekeyNewCellId &&
    retryAt &&
    request.method === "POST" &&
    upstream.ok &&
    upstream.body
  ) {
    const contentType = upstream.headers.get("content-type");
    if (isEventStreamContentType(contentType)) {
      return new Response(rekeyingEventStream(upstream.body, retryAt), {
        status: upstream.status,
        headers: relayedHeaders,
      });
    }
    const answer = await readBoundedCellAnswer(upstream.body);
    if ("stream" in answer) {
      return new Response(answer.stream, { status: upstream.status, headers: relayedHeaders });
    }
    const reply = rekeyReplyBody(answer.bytes, retryAt);
    return new Response(reply ?? answer.bytes, {
      status: upstream.status,
      headers: relayedHeaders,
    });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: relayedHeaders,
  });
}

function uploadUnavailable(): Response {
  return errorResponse(401, "UPLOAD_HANDOFF_UNAVAILABLE");
}

/** HEAD has no body, and the session relay never copies this gateway-owned header. */
function uploadSessionAuthorityEnded(): Response {
  const headers = new Headers(CACHE_HEADERS);
  setRenamed(headers, CLOUD_UPLOAD_SESSION_REFUSAL_HEADER, CLOUD_UPLOAD_SESSION_AUTHORITY_ENDED);
  return Response.json({ error: CLOUD_UPLOAD_SESSION_AUTHORITY_ENDED }, { status: 401, headers });
}

function uploadRekeying(retryAt: string): Response {
  const refusal = rekeyingError(retryAt);
  return Response.json(
    { error: CELL_REKEYING_CODE, message: refusal.message, retry_at: refusal.retry_at },
    { status: 503, headers: CACHE_HEADERS }
  );
}

/**
 * The login a delegated upload may still act for: its family, grant, client
 * admission, tenant and cell as they are now, identical to the capsule's,
 * on a cell still selected for uploads. The route capsule and the session
 * capsule both carry these origin fields, so this recheck serves either.
 */
async function currentUploadLogin(
  origin: CloudOAuthOrigin,
  config: ExomemCloudConfig,
  findLogin: typeof findCloudOAuthLogin
): Promise<ActiveCloudOAuthLogin | null> {
  const login = await findLogin(
    { familyId: origin.family_id, grantId: origin.grant_id },
    config.acceptedResources
  );
  if (!login || !sameCloudOrigin(cloudOAuthOrigin(login), origin)) return null;
  return cloudUploadEnabled(config, login.cellId) ? login : null;
}

/**
 * The delegated-upload route (bridge-cloud-agent-uploads). The caller holds
 * only its handoff token: the gateway's signed route capsule around the
 * cell's single-use ticket. Every check below runs before a body byte is read
 * or a cell is contacted; the cell then checks the ticket's own binding.
 */
export async function handleCloudUploadRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const arrivedAt = Date.now();
  const config = dependencies.config ?? loadExomemCloudConfig();
  const findLogin = dependencies.findLogin ?? findCloudOAuthLogin;
  const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;
  const key = config.artifactSigningKey;

  // 1. With no cell selected the route does not exist.
  if (!key || !cloudUploadsConfigured(config)) {
    return new Response(null, { status: 404, headers: CACHE_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...CACHE_HEADERS, allow: "POST" } });
  }
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }

  // 2–3. The capsule's signature, audience, issuer, lifetime and endpoint, then current
  // authority and write admission. A capsule that fails costs no query; a valid one costs
  // one indexed read, and its identity limit applies after.
  const admitted = await admitCloudUploadEnvelope(request, ["upload"], config, key, findLogin);
  if ("response" in admitted) return admitted.response;
  const { ticket, route, login } = admitted;
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_CLOUD_UPLOAD_BODY_BYTES)
  ) {
    return errorResponse(413, "TOO_LARGE");
  }

  const identityKey = `${login.tenantId}:${login.clientId}`;
  if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.mcpIdentity, identityKey))) {
    return errorResponse(429, "RATE_LIMITED");
  }
  const slot = cloudCallSlot({
    app: identityKey,
    tenantId: login.tenantId,
    signal: request.signal,
    arrivedAt,
    server: dependencies.serverSlot,
  });
  const outcome = await slot.take();
  if (outcome !== "taken") return withoutSlot(outcome);
  const relay = async (): Promise<Response> => {
    const recheck = () => currentUploadLogin(route, config, findLogin);
    // The owner may have disconnected the app while the upload waited; no byte has gone out yet.
    const current = slot.waited() ? await recheck() : login;
    if (!current) return uploadUnavailable();
    if (request.signal.aborted) return callerLeft();
    const refused = refuseUploadWrite(current);
    if (refused) return refused;
    return relayUploadToCell(request, current, ticket, key, config, dependencies, recheck);
  };
  try {
    return releaseConcurrencyWhenBodyEnds(await relay(), slot.release);
  } catch (error) {
    slot.release();
    throw error;
  }
}

async function relayUploadToCell(
  request: Request,
  login: ActiveCloudOAuthLogin,
  ticket: string,
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies,
  recheck: () => Promise<ActiveCloudOAuthLogin | null>
): Promise<Response> {
  // 4. Fresh origin bound to this ticket, the derived cell bearer, and the
  // cell's fixed receiver. The caller's bearer and headers never reach it.
  const headers = await cellUploadHeaders(login, key, config, { purpose: "upload", ticket });
  setRenamed(headers, CLOUD_UPLOAD_TICKET_HEADER, ticket);
  const contentType = request.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  forwardContentLength(request, headers);

  const called = await callUploadCell(
    request,
    login,
    CLOUD_UPLOAD_PATH,
    headers,
    true,
    dependencies
  );
  if ("response" in called) return called.response;
  const upstream = called.upstream;
  const answer = await readCellUploadAnswerBytes(upstream);
  if (answer === null) return errorResponse(502, "CELL_ANSWER_INVALID");
  // The cell refuses a ticket with this code; any other 401 means its bearer disagreed.
  if (upstream.status === 401 && answer.value.code !== CELL_TICKET_REFUSAL) {
    return errorResponse(502, "CELL_AUTH_MISMATCH");
  }
  // 5. A login that ended while the bytes streamed gets no handle. The cell has the bytes by then
  // and may have kept the file.
  if (upstream.status === 201 && !(await recheck())) return uploadUnavailable();
  const relayed = new Headers(CACHE_HEADERS);
  if (!relayRenamed(upstream.headers, relayed, CLOUD_UPLOAD_STATE_HEADER)) {
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  return cellAnswerResponse(answer, upstream.status, relayed);
}

/**
 * What every upload route sends the cell before its own headers: the derived
 * cell bearer and a fresh origin proof for this one request. The caller's
 * bearer and headers never reach the cell.
 */
export async function cellUploadHeaders(
  login: ActiveCloudOAuthLogin,
  key: KeyObject,
  config: ExomemCloudConfig,
  proof: Parameters<typeof signCloudOriginProof>[2]
): Promise<Headers> {
  const headers = new Headers({
    "accept-encoding": "identity",
    authorization: `Bearer ${deriveCloudCellBearer(config.cellTokenKey, login.cellId)}`,
    "x-request-id": randomUUID(),
  });
  setRenamed(headers, CLOUD_ORIGIN_HEADER, await signCloudOriginProof(login, key, proof));
  return headers;
}

/** One request of an upload route to its cell. It rejects when no answer of the cell arrives. */
export function fetchUploadCell(
  login: ActiveCloudOAuthLogin,
  path: string,
  init: Pick<RequestInit, "method" | "headers" | "body" | "signal">,
  dependencies: CloudGatewayDependencies
): Promise<Response> {
  const fetchCell = dependencies.fetchCell ?? defaultFetchCell;
  return fetchCell(`${cellOriginFor(dependencies, login)}${path}`, {
    ...init,
    duplex: "half",
    // Upload proofs and tickets may go only to the route selected by the gateway.
    redirect: "error",
    dispatcher: (dependencies.upstream ?? gatewayCloudUpstream()).dispatcher,
  } as RequestInit);
}

/**
 * One upload route's call to its cell, with the request's own method. Only a
 * route whose contract carries a body streams the caller's; a refused
 * connection or a late answer is the cell's fault, never the caller's.
 */
async function callUploadCell(
  request: Request,
  login: ActiveCloudOAuthLogin,
  path: string,
  headers: Headers,
  streamBody: boolean,
  dependencies: CloudGatewayDependencies
): Promise<{ upstream: Response } | { response: Response }> {
  try {
    const body = streamBody ? request.body : undefined;
    const init = { method: request.method, headers, body, signal: request.signal };
    return { upstream: await fetchUploadCell(login, path, init, dependencies) };
  } catch (error) {
    if (isCellHeadersTimeout(error)) return { response: errorResponse(504, "CELL_TIMEOUT") };
    return { response: errorResponse(503, "CELL_NOT_READY") };
  }
}

/**
 * The caller's body, ended with an error once it sends nothing for `idleMs`.
 * The cell keeps the bytes that arrived, so the part resumes from its offset.
 */
export function idleBounded(
  body: ReadableStream<Uint8Array>,
  idleMs: number
): { body: ReadableStream<Uint8Array>; stalled: () => boolean } {
  const reader = body.getReader();
  let stalled = false;
  const bounded = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let timer: NodeJS.Timeout | undefined;
        const idle = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            stalled = true;
            reject(new Error("UPLOAD_PART_IDLE"));
          }, idleMs);
        });
        try {
          const { done, value } = await Promise.race([reader.read(), idle]);
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          await reader.cancel(error).catch(() => undefined);
          controller.error(error);
        } finally {
          clearTimeout(timer);
        }
      },
      // The caller's own body rejects this when they disconnect, and nobody waits for the answer.
      cancel(reason) {
        return reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 }
  );
  return { body: bounded, stalled: () => stalled };
}

/**
 * Relays one renamed answer header under both spellings, so a client from
 * before the rename and one after both read it. False when the cell's two
 * spellings disagree: the caller answers that as a malformed cell answer.
 */
function relayRenamed(from: Headers, to: Headers, pair: RenamedHeader): boolean {
  const value = readRenamed(from, pair);
  if (value === RENAMED_HEADER_CONFLICT) return false;
  if (value !== null) setRenamed(to, pair, value);
  return true;
}

/**
 * Write admission for every upload route, so none drifts from another: only a
 * running cell takes a write, and a cell being re-keyed says when to retry.
 * The cell refuses every session request on a read-only cell, reads included.
 */
export function refuseUploadWrite(login: ActiveCloudOAuthLogin): Response | null {
  if (login.cellDesiredState !== "running") {
    const retryAt = login.rekeyRetryAt?.toISOString();
    if (tenantLockEnabled() && login.rekeyNewCellId && retryAt) return uploadRekeying(retryAt);
    return errorResponse(503, "CELL_NOT_READY");
  }
  return refuseUnaddressableCell(login);
}

type CellUploadAnswer = { bytes: Uint8Array<ArrayBuffer>; value: Record<string, unknown> };

/**
 * The cell's small JSON object with its exact bytes: the wire contract relays
 * the body byte for byte, because the client's served line reads it as sent.
 */
export async function readCellUploadAnswerBytes(
  upstream: Response
): Promise<CellUploadAnswer | null> {
  if (!upstream.body) return null;
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > CLOUD_UPLOAD_CELL_ANSWER_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const exact = new Uint8Array(Buffer.concat(chunks));
    const parsed: unknown = JSON.parse(Buffer.from(exact).toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? { bytes: exact, value: parsed as Record<string, unknown> }
      : null;
  } catch {
    return null;
  }
}

/** The relayed JSON answer: the cell's exact bytes, never a re-serialization. */
function cellAnswerResponse(answer: CellUploadAnswer, status: number, headers: Headers): Response {
  headers.set("content-type", "application/json");
  return new Response(answer.bytes, { status, headers });
}

/** Forwards the client's declared body length, so the cell sees the size it was sent. */
export function forwardContentLength(request: Request, headers: Headers): void {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared)) headers.set("content-length", declared);
}

/**
 * All three session routes answer 404 unless the flag is on and a cell is
 * selected: create (`/upload/sessions`), the sender (`/upload/sessions/sender`)
 * and one session's own route (`/upload/sessions/{id}`).
 */
function uploadSessionRoutesEnabled(
  config: ExomemCloudConfig,
  key: KeyObject | undefined
): boolean {
  return Boolean(key && config.uploadSessionsEnabled && cloudUploadsConfigured(config));
}

/**
 * What a session slot costs: one place so the create and the session
 * routes cannot drift on which pool bounds them.
 */
function takeUploadSessionSlot(
  slotKey: string,
  dependencies: CloudGatewayDependencies
): (() => void) | null {
  return acquirePoolSlot(
    slotKey,
    uploadSessionPool,
    dependencies.maxUploadSessions ?? cloudUploadSessionLimit()
  );
}

type AdmittedUploadEnvelope =
  | { ticket: string; route: CloudUploadRoute; login: ActiveCloudOAuthLogin }
  | { response: Response };

/**
 * Steps 2–3 of the upload handoff route for any of the contract's envelope
 * kinds: the bearer envelope must be accepted by the route, its capsule verifies,
 * the login is rechecked as it is now, and only a running cell takes a write.
 */
async function admitCloudUploadEnvelope(
  request: Request,
  kinds: readonly CloudUploadEnvelopeKind[],
  config: ExomemCloudConfig,
  key: KeyObject,
  findLogin: typeof findCloudOAuthLogin
): Promise<AdmittedUploadEnvelope> {
  let ticket: string;
  let route: CloudUploadRoute;
  try {
    const handoff = parseCloudUploadAuthorization(request.headers.get("authorization"), kinds);
    ticket = handoff.ticket;
    route = await verifyCloudUploadRoute(handoff.capsule, key, config.acceptedResources);
  } catch {
    return { response: uploadUnavailable() };
  }
  const login = await currentUploadLogin(route, config, findLogin);
  if (!login) return { response: uploadUnavailable() };
  const refused = refuseUploadWrite(login);
  if (refused) return { response: refused };
  return { ticket, route, login };
}

/**
 * The identity rate limit, the session pool slot and the server's in-flight
 * slot for one session request. The pool bounds these streams, so
 * they leave the server's count — like the media pool, hours of parts never
 * fill the cap MCP calls share.
 */
async function admitUploadSessionTraffic(
  login: ActiveCloudOAuthLogin,
  dependencies: CloudGatewayDependencies
): Promise<{ release: () => void } | { response: Response }> {
  const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;
  const identityKey = `${login.tenantId}:${login.clientId}`;
  if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.uploadSessionIdentity, identityKey))) {
    return { response: uploadSessionBusy() };
  }
  // Slots count per tenant, not per client: a tenant's several clients cannot hold the pool.
  const release = takeUploadSessionSlot(login.tenantId, dependencies);
  if (!release) return { response: uploadSessionBusy() };
  dependencies.serverSlot?.release();
  return { release };
}

function uploadSessionBusy(): Response {
  return Response.json(
    { error: "RATE_LIMITED" },
    {
      status: 429,
      headers: { ...CACHE_HEADERS, "retry-after": String(UPLOAD_SESSION_RETRY_AFTER_SECONDS) },
    }
  );
}

/**
 * Fetch the sender for a client that holds a save's upload envelope. The
 * gateway checks the envelope's login once, then reads the sender with an
 * `upload-sender` proof that binds nothing and forwards no ticket, so no
 * ticket and proof that could spend it travel on a read (D2).
 */
export async function handleCloudUploadSessionSenderRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const config = dependencies.config ?? loadExomemCloudConfig();
  const key = config.artifactSigningKey;
  if (!key || !uploadSessionRoutesEnabled(config, key)) {
    return new Response(null, { status: 404, headers: CACHE_HEADERS });
  }
  if (!CLOUD_UPLOAD_SESSION_SENDER_METHODS.includes(request.method)) {
    return new Response(null, {
      status: 405,
      headers: { ...CACHE_HEADERS, allow: CLOUD_UPLOAD_SESSION_SENDER_METHODS.join(", ") },
    });
  }
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }
  const admitted = await admitCloudUploadEnvelope(
    request,
    ["upload"],
    config,
    key,
    dependencies.findLogin ?? findCloudOAuthLogin
  );
  if ("response" in admitted) return admitted.response;
  const { login } = admitted;
  const traffic = await admitUploadSessionTraffic(login, dependencies);
  if ("response" in traffic) return traffic.response;
  try {
    const headers = await cellUploadHeaders(login, key, config, { purpose: "upload-sender" });
    const called = await callUploadCell(
      request,
      login,
      CLOUD_UPLOAD_SESSION_SENDER_PATH,
      headers,
      false,
      dependencies
    );
    if ("response" in called) return called.response;
    return await relayUploadSenderAnswer(called.upstream);
  } finally {
    traffic.release();
  }
}

async function relayUploadSenderAnswer(upstream: Response): Promise<Response> {
  // No ticket reaches the cell here, so its 401 refuses this gateway's proof, never the
  // client's handoff: relaying its "handoff unusable" answer would make a client drop a live one.
  if (upstream.status === 401) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_AUTH_MISMATCH");
  }
  const contentType = upstream.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (upstream.status !== 200 || contentType !== "text/plain") {
    await upstream.body?.cancel().catch(() => undefined);
    // Only "busy, try later" crosses, with the cell's own wait; any other
    // cell failure is a fault behind this gateway.
    if (upstream.status === 429 || upstream.status === 503) {
      const retryAfter = upstream.headers.get("retry-after");
      return Response.json(
        { error: "UPLOAD_SENDER_UNAVAILABLE" },
        {
          status: upstream.status,
          headers: {
            ...CACHE_HEADERS,
            ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
          },
        }
      );
    }
    return errorResponse(
      502,
      upstream.status >= 400 ? "UPLOAD_SENDER_UNAVAILABLE" : "CELL_ANSWER_INVALID"
    );
  }
  try {
    // The served line pins the sender's digest, so preserve the cell's exact bytes.
    const bytes = await readBoundedBytes(upstream, CLOUD_UPLOAD_CELL_ANSWER_MAX_BYTES);
    return new Response(new Uint8Array(bytes), {
      headers: { ...CACHE_HEADERS, "content-type": "text/plain; charset=utf-8" },
    });
  } catch {
    if (!upstream.body?.locked) await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
}

/**
 * Session creation (add-cloud-upload-sessions D2). The caller holds only its
 * upload handoff envelope; on the cell's 201 the gateway signs the session
 * capsule and returns it joined with the cell's secret. Every check runs
 * before a body byte or a cell is contacted.
 */
export async function handleCloudUploadSessionCreateRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const config = dependencies.config ?? loadExomemCloudConfig();
  const findLogin = dependencies.findLogin ?? findCloudOAuthLogin;
  const key = config.artifactSigningKey;

  // 1. With no flag or no cell selected the route does not exist.
  if (!uploadSessionRoutesEnabled(config, key)) {
    return new Response(null, { status: 404, headers: CACHE_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...CACHE_HEADERS, allow: "POST" } });
  }
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }

  // The cell checks the binding in the stored ticket before it spends an upload envelope.
  const admitted = await admitCloudUploadEnvelope(
    request,
    ["resumable", "upload"],
    config,
    key as KeyObject,
    findLogin
  );
  if ("response" in admitted) return admitted.response;
  const { ticket, route, login } = admitted;

  const admittedTraffic = await admitUploadSessionTraffic(login, dependencies);
  if ("response" in admittedTraffic) return admittedTraffic.response;
  const release = admittedTraffic.release;
  try {
    return releaseConcurrencyWhenBodyEnds(
      await relaySessionCreateToCell(
        request,
        login,
        route,
        ticket,
        key as KeyObject,
        config,
        dependencies,
        () => currentUploadLogin(route, config, findLogin)
      ),
      release
    );
  } catch (error) {
    release();
    throw error;
  }
}

async function relaySessionCreateToCell(
  request: Request,
  login: ActiveCloudOAuthLogin,
  route: CloudUploadRoute,
  ticket: string,
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies,
  recheck: () => Promise<ActiveCloudOAuthLogin | null>
): Promise<Response> {
  // The caller's ticket, resumable or save-bound, and a proof bound to it —
  // none of the caller's own headers except the create's three tus fields.
  // The cell serves no creation-with-upload, so the create carries no body.
  const headers = await cellUploadHeaders(login, key, config, { purpose: "upload", ticket });
  setRenamed(headers, CLOUD_UPLOAD_TICKET_HEADER, ticket);
  for (const name of CREATE_RELAYED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  const called = await callUploadCell(
    request,
    login,
    CLOUD_UPLOAD_SESSIONS_PATH,
    headers,
    false,
    dependencies
  );
  if ("response" in called) return called.response;
  const upstream = called.upstream;
  // A created session answers in headers only; a refusal carries the small JSON.
  const answer = await readCellUploadAnswerBytes(upstream);
  if (upstream.status === 401 && answer?.value.code !== CELL_TICKET_REFUSAL) {
    return errorResponse(502, "CELL_AUTH_MISMATCH");
  }

  // The contract's tus_relayed answer headers; `Location` is set only after the
  // session id it names passes the check below, and a refusal has none.
  const relayed = new Headers(CACHE_HEADERS);
  for (const name of CLOUD_UPLOAD_TUS_RELAYED_HEADERS) {
    if (name === "location") continue;
    const value = upstream.headers.get(name);
    if (value !== null) relayed.set(name, value);
  }
  if (!relayRenamed(upstream.headers, relayed, CLOUD_UPLOAD_STATE_HEADER)) {
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  const body = (status: number) =>
    answer === null
      ? new Response(null, { status, headers: relayed })
      : cellAnswerResponse(answer, status, relayed);
  if (upstream.status !== 201) {
    return body(upstream.status);
  }
  // A login revoked while the request was open mints no capsule.
  if (!(await recheck())) return uploadUnavailable();
  const location = upstream.headers.get("location");
  const cellSecret = readRenamed(upstream.headers, CLOUD_UPLOAD_SESSION_SECRET_HEADER);
  const sessionId = location?.startsWith(`${CLOUD_UPLOAD_SESSIONS_PATH}/`)
    ? location.slice(CLOUD_UPLOAD_SESSIONS_PATH.length + 1)
    : null;
  if (
    sessionId === null ||
    !CLOUD_SESSION_ID_PATTERN.test(sessionId) ||
    typeof cellSecret !== "string" ||
    !cellSecret
  ) {
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  const capsule = await signCloudUploadSession(login, sessionId, key);
  // Relative, as the contract's tus_relayed says: clients join it to the base URL they called.
  relayed.set("location", `${CLOUD_UPLOAD_SESSIONS_PATH}/${sessionId}`);
  // The contract's composite secret: the caller resends it whole; only the cell
  // secret half ever reaches the cell again.
  setRenamed(
    relayed,
    CLOUD_UPLOAD_SESSION_SECRET_HEADER,
    `${Buffer.from(capsule, "ascii").toString("hex")}:${cellSecret}`
  );
  return body(201);
}

/**
 * One session's routes (add-cloud-upload-sessions D2). The caller holds the
 * composite secret creation returned; every check below — secret grammar,
 * capsule, path binding, the login as it is now — runs before the cell is
 * contacted, and only the cell's secret half is forwarded.
 */
export async function handleCloudUploadSessionRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const config = dependencies.config ?? loadExomemCloudConfig();
  const findLogin = dependencies.findLogin ?? findCloudOAuthLogin;
  const key = config.artifactSigningKey;

  // 1. The routes exist only with the flag and a selected cell, like `/upload`.
  if (!uploadSessionRoutesEnabled(config, key)) {
    return new Response(null, { status: 404, headers: CACHE_HEADERS });
  }
  if (!CLOUD_UPLOAD_SESSION_METHODS.includes(request.method)) {
    return new Response(null, {
      status: 405,
      headers: { ...CACHE_HEADERS, allow: [...CLOUD_UPLOAD_SESSION_METHODS].sort().join(", ") },
    });
  }
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }

  // 2. The path's session id, under the contract's session_id_pattern.
  const pathname = new URL(request.url).pathname;
  const sessionId = pathname.startsWith(`${CLOUD_UPLOAD_SESSIONS_PATH}/`)
    ? pathname.slice(CLOUD_UPLOAD_SESSIONS_PATH.length + 1)
    : "";
  if (!CLOUD_SESSION_ID_PATTERN.test(sessionId)) {
    return errorResponse(404, "UPLOAD_SESSION_NOT_FOUND");
  }

  // 3. The composite secret's grammar: hex capsule that re-encodes identically,
  // split at the first colon, then the cell's secret.
  // A pair whose two spellings disagree is refused like any malformed secret.
  const secret = readRenamed(request.headers, CLOUD_UPLOAD_SESSION_SECRET_HEADER);
  let capsule: string;
  let cellSecret: string;
  try {
    ({ capsule, cellSecret } = parseCloudUploadSessionSecret(
      secret === RENAMED_HEADER_CONFLICT ? null : secret
    ));
  } catch {
    return uploadUnavailable();
  }

  // 4. The capsule's signature, audience, issuer, lifetime and exact fields.
  let verified: Awaited<ReturnType<typeof verifyCloudUploadSession>>;
  try {
    verified = await verifyCloudUploadSession(capsule, key as KeyObject, config.acceptedResources);
  } catch {
    return uploadUnavailable();
  }

  // 5. The capsule governs this one session and no other path.
  if (verified.state === "expired") {
    return verified.sessionId === sessionId ? uploadSessionAuthorityEnded() : uploadUnavailable();
  }
  const { session } = verified;
  if (session.session_id !== sessionId) return uploadUnavailable();

  // 6. The login as it is now: same family, grant and cell, cell still selected.
  const login = await currentUploadLogin(session, config, findLogin);
  if (!login) {
    const loginEnded = dependencies.uploadLoginEnded ?? cloudUploadLoginEnded;
    const ended = await loginEnded({
      familyId: session.family_id,
      grantId: session.grant_id,
      resource: session.resource,
    });
    return ended ? uploadSessionAuthorityEnded() : uploadUnavailable();
  }
  const refused = refuseUploadWrite(login);
  if (refused) return refused;

  // 7. A part's own bounds, refused before its body is ever read.
  if (request.method === "PATCH") {
    const contentType = request.headers.get("content-type");
    if (contentType === null || contentType.split(";")[0].trim() !== UPLOAD_PATCH_CONTENT_TYPE) {
      return errorResponse(415, "INVALID_UPLOAD");
    }
    const declared = request.headers.get("content-length");
    if (
      declared !== null &&
      (!/^\d+$/.test(declared) || Number(declared) > CLOUD_UPLOAD_PATCH_MAX_BYTES)
    ) {
      return errorResponse(413, "TOO_LARGE");
    }
  }

  const admittedTraffic = await admitUploadSessionTraffic(login, dependencies);
  if ("response" in admittedTraffic) return admittedTraffic.response;
  const release = admittedTraffic.release;
  try {
    return releaseConcurrencyWhenBodyEnds(
      await relaySessionToCell(
        request,
        login,
        sessionId,
        cellSecret,
        key as KeyObject,
        config,
        dependencies
      ),
      release
    );
  } catch (error) {
    release();
    throw error;
  }
}

async function relaySessionToCell(
  request: Request,
  login: ActiveCloudOAuthLogin,
  sessionId: string,
  cellSecret: string,
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies
): Promise<Response> {
  // A proof bound to this one session; of the composite secret only the cell's
  // half crosses — the capsule is the caller's authority here, never the cell's.
  const headers = await cellUploadHeaders(login, key, config, {
    purpose: "upload-session",
    sessionId,
  });
  setRenamed(headers, CLOUD_UPLOAD_SESSION_SECRET_HEADER, cellSecret);
  for (const name of CLOUD_UPLOAD_TUS_RELAYED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (request.method === "PATCH") forwardContentLength(request, headers);

  // PATCH is the contract's only body-carrying session method; it streams, bounded when idle.
  const bounded =
    request.method === "PATCH" && request.body
      ? idleBounded(request.body, dependencies.uploadPartIdleMs ?? UPLOAD_PART_IDLE_MS)
      : null;
  const part = bounded
    ? new Request(request, { body: bounded.body, duplex: "half" } as RequestInit)
    : request;
  const called = await callUploadCell(
    part,
    login,
    `${CLOUD_UPLOAD_SESSIONS_PATH}/${sessionId}`,
    headers,
    request.method === "PATCH",
    dependencies
  );
  if ("response" in called) {
    // The caller stopped sending, not the cell: it resumes from the cell's offset.
    return bounded?.stalled() ? errorResponse(408, "UPLOAD_PART_IDLE") : called.response;
  }
  const upstream = called.upstream;
  // The cell answers a bad secret with its session 404; a 401 is ours — the
  // bearer or proof disagreed — so it reads as a gateway fault.
  if (upstream.status === 401) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_AUTH_MISMATCH");
  }
  const relayed = new Headers(CACHE_HEADERS);
  for (const name of [...CLOUD_UPLOAD_TUS_RELAYED_HEADERS, "content-length"]) {
    const value = upstream.headers.get(name);
    if (value !== null) relayed.set(name, value);
  }
  // The capsule is verified by now. The cell marks a 404 or 410 only when it knows this
  // session is gone (D9): its bare 404 may be a session route that is switched off. A
  // marked answer becomes this gateway's own terminal refusal; the mark never crosses.
  const mark = CLOUD_UPLOAD_SESSION_GONE_STATUSES.includes(upstream.status)
    ? readRenamed(upstream.headers, CLOUD_UPLOAD_CELL_REFUSAL_HEADER)
    : null;
  if (
    mark === RENAMED_HEADER_CONFLICT ||
    !relayRenamed(upstream.headers, relayed, CLOUD_UPLOAD_STATE_HEADER)
  ) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  if (mark === CLOUD_UPLOAD_SESSION_GONE) {
    setRenamed(relayed, CLOUD_UPLOAD_SESSION_REFUSAL_HEADER, CLOUD_UPLOAD_SESSION_GONE);
  }
  // The body streams through untouched: the contract relays it byte for byte.
  return new Response(upstream.body, { status: upstream.status, headers: relayed });
}

/**
 * The exact-original download route (add-cloud-media-store). The caller holds
 * its OAuth access token, as on the MCP route; or, from a signed-in browser, a
 * download ticket that the app minted for this path (add-cloud-media-access);
 * or, from an agent's shell, a ticket that its own cell made for this path
 * (fetch-cloud-originals-with-a-ticket).
 * Every check below runs before the cell is contacted; each GET, range
 * requests included, gets its own proof.
 */
export async function handleCloudDownloadRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const arrivedAt = Date.now();
  const config = dependencies.config ?? loadExomemCloudConfig();
  const key = config.artifactSigningKey;

  // 1. With no cell selected the route does not exist; the cell serves it only for the same key.
  if (!key || !cloudUploadsConfigured(config)) {
    return new Response(null, { status: 404, headers: CACHE_HEADERS });
  }
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { ...CACHE_HEADERS, allow: "GET" } });
  }
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }

  // 2a. A browser's ticket is its own credential, resolved by its own branch.
  const requestUrl = new URL(request.url);
  const tickets = requestUrl.searchParams.getAll("ticket");
  if (tickets.length > 0) {
    return forTicket(
      await serveBrowserTicket(request, requestUrl, tickets, key, config, dependencies)
    );
  }
  // 2b. An agent's ticket is a bearer, told apart by its prefix before the OAuth lookup.
  const agentTicket = cloudDownloadTicketIn(request.headers.get("authorization"));
  if (agentTicket !== null) {
    return forTicket(
      await serveAgentTicket(request, requestUrl, agentTicket, key, config, dependencies)
    );
  }

  // 2. Token lookup, in the MCP route's order — the shared
  // admission helper (review B4). This route keeps its OAuth-only contract:
  // an `exs_` bearer is refused without touching either lookup, so no service
  // credential — and no OAuth token whose bytes collided with the prefix —
  // can reach a cell here.
  const admitted = await authenticateCloudBearer(request, dependencies, config, {
    serviceCredentials: false,
  });
  if ("response" in admitted) return admitted.response;
  const { access } = admitted;

  // 3. The one query parameter, decoded once; the proof binds exactly this value.
  const path = requestedPath(requestUrl);
  if (path === null) return errorResponse(400, "PATH_REQUIRED");

  // 4. The rest is the ticket branches' too: the identity's limits, then the login as it is now.
  return serveDownloadForLogin(
    request,
    path,
    {
      cellId: access.cellId,
      tenantId: access.tenantId,
      identityKey: `${access.tenantId}:${access.clientId}`,
      arrivedAt,
      selector: { familyId: access.familyId, grantId: access.grantId },
      // Re-check the login as it is now, as the upload relay does.
      accepts: (login) => sameCloudOrigin(cloudOAuthOrigin(login), cloudOAuthOrigin(access)),
      refuse: () => unauthorized(config, request),
    },
    key,
    config,
    dependencies
  );
}

async function findImportServingTarget(access: ActiveCloudOAuthLogin, importId: string) {
  const { rows } = await executeExomemSql`
    SELECT cell.import_storage_binding_id AS binding_id, cell.import_serving_pod_uid AS pod_uid,
           host(cell.import_serving_pod_ip) AS pod_ip, cell.import_serving_registration_id AS registration_id,
           cell.import_serving_reply_key AS reply_key
    FROM exomem_cloud_cells AS cell
    JOIN exomem_cloud_imports AS request
      ON request.cell_id = cell.cell_id AND request.import_storage_binding_id = cell.import_storage_binding_id
    WHERE cell.cell_id = ${access.cellId} AND cell.tenant_id = ${access.tenantId}::uuid
      AND cell.desired_state = 'running' AND cell.import_serving_reply_until > clock_timestamp()
      AND request.import_id = ${importId}::uuid AND request.requested_state = 'requested'
      AND request.observed_state = 'key_ready'
      AND request.recipient_lookup_until > statement_timestamp()
  `;
  return rows[0] as
    | {
        binding_id: string;
        pod_uid: string;
        pod_ip: string;
        registration_id: string;
        reply_key: Buffer;
      }
    | undefined;
}

export async function handleCloudImportRecipientRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const config = dependencies.config ?? loadExomemCloudConfig();
  const key = config.artifactSigningKey;
  if (!key) return errorResponse(404, "NOT_FOUND");
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }
  const arrivedAt = Date.now();
  const stop = new AbortController();
  const deadline = performance.now() + IMPORT_RECIPIENT_TIMEOUT_MS;
  const signal = AbortSignal.any([
    request.signal,
    stop.signal,
    AbortSignal.timeout(IMPORT_RECIPIENT_TIMEOUT_MS),
  ]);
  const budget = createExomemWaitBudget({
    lockTimeoutMs: 200,
    statementTimeoutMs: 300,
    signal,
    deadline,
  });
  let release: (() => void) | null = null;
  try {
    const admitted = await budget.run(() =>
      authenticateCloudBearer(request, dependencies, config, {
        serviceCredentials: false,
      })
    );
    if ("response" in admitted) return admitted.response;
    let { access } = admitted;
    const ids = new URL(request.url).searchParams.getAll("import_id");
    const parsed = cloudImportRecipientId.safeParse(ids.length === 1 ? ids[0] : undefined);
    if (!parsed.success) return errorResponse(400, "IMPORT_REQUEST_INVALID");
    if (access.cellDesiredState !== "running") return errorResponse(503, "CELL_NOT_READY");

    const identity = access.tenantId;
    const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;
    if (!(await budget.run(() => takeRateLimit(EXOMEM_RATE_LIMITS.mcpIdentity, identity)))) {
      return errorResponse(429, "RATE_LIMITED");
    }
    const slot = cloudCallSlot({
      app: `${identity}:${access.clientId}`,
      tenantId: access.tenantId,
      signal: request.signal,
      arrivedAt,
      server: dependencies.serverSlot,
      // This route answers within its own deadline, the wait included.
      maxWaitMs: IMPORT_RECIPIENT_TIMEOUT_MS,
    });
    release = slot.release;
    const outcome = await slot.take();
    if (outcome !== "taken") return withoutSlot(outcome);
    if (slot.waited()) {
      const still = await budget.run(() =>
        authenticateCloudBearer(request, dependencies, config, { serviceCredentials: false })
      );
      if ("response" in still) return still.response;
      if (still.access.cellDesiredState !== "running") return errorResponse(503, "CELL_NOT_READY");
      access = still.access;
    }
    const findTarget = dependencies.findImportServingTarget ?? findImportServingTarget;
    const target = await budget.run(() => findTarget(access, parsed.data));
    if (!target) return errorResponse(503, "CELL_NOT_READY");
    const address = isIP(target.pod_ip);
    if (!address) return errorResponse(503, "CELL_NOT_READY");
    const host = address === 6 ? `[${target.pod_ip}]` : target.pod_ip;
    const fetchCell = dependencies.fetchCell ?? defaultFetchCell;
    const cell = dependencies.cellOrigin?.(access.cellId) ?? `http://${host}:${CELL_PORT}`;
    const url = new URL(CLOUD_IMPORT_RECIPIENT_PATH, cell);
    url.searchParams.set("import_id", parsed.data);
    const proof = await budget.run(() =>
      signCloudOriginProof(access, key, {
        purpose: "import-recipient",
        importId: parsed.data,
        servingPodUid: target.pod_uid,
        storageBindingId: target.binding_id,
        registrationId: target.registration_id,
      })
    );
    const proofHeaders = new Headers();
    setRenamed(proofHeaders, CLOUD_ORIGIN_HEADER, proof);
    const response = await budget.run(() =>
      fetchCell(url, {
        method: "GET",
        headers: proofHeaders,
        redirect: "manual",
        signal,
        dispatcher: (dependencies.upstream ?? gatewayCloudUpstream()).dispatcher,
      } as RequestInit)
    );
    if (!response.ok && response.status !== 404) return errorResponse(502, "CELL_ANSWER_INVALID");
    const body = await budget.run(() =>
      readBoundedJsonRequest(response, IMPORT_RECIPIENT_MAX_BYTES)
    );
    if (response.status === 404) {
      return body &&
        typeof body === "object" &&
        "code" in body &&
        body.code === "IMPORT_KEY_NOT_READY"
        ? errorResponse(404, "IMPORT_KEY_NOT_READY")
        : errorResponse(502, "CELL_ANSWER_INVALID");
    }
    const reply = await budget.run(() =>
      verifyImportRecipientReply(body, target.reply_key, proof, {
        cellId: access.cellId,
        importId: parsed.data,
        podUid: target.pod_uid,
        storageBindingId: target.binding_id,
        registrationId: target.registration_id,
      })
    );
    return reply
      ? Response.json(reply, { headers: CACHE_HEADERS })
      : errorResponse(502, "CELL_ANSWER_INVALID");
  } catch {
    if (signal.aborted || budget.timedOut) return errorResponse(503, "CELL_NOT_READY");
    return errorResponse(502, "CELL_ANSWER_INVALID");
  } finally {
    stop.abort();
    // The server's place and the slot of a caller who left return when this ends. Without the wait,
    // callers who connect and leave could start any number of lookups.
    if (request.signal.aborted) await budget.idle();
    release?.();
  }
}

/** The route's one `path`, decoded; null when it is missing, empty or repeated. */
function requestedPath(url: URL): string | null {
  const paths = url.searchParams.getAll("path");
  return paths.length === 1 && paths[0] !== "" ? paths[0] : null;
}

/**
 * The browser branch of the download route. The ticket is the whole credential
 * and names a tenant, a cell, the owner's Home login and this exact path. It
 * is checked without a login lookup or a cell request first; then the login is
 * resolved as it is now, which is where a revoked grant, a blocked owner or a
 * deleting account ends it, and the same per-request limits apply as on the
 * OAuth branch.
 */
async function serveBrowserTicket(
  request: Request,
  url: URL,
  tickets: string[],
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies
): Promise<Response> {
  // A ticket in the URL plus a bearer is two answers to "who is asking".
  if (request.headers.has("authorization")) return errorResponse(400, "AMBIGUOUS_CREDENTIAL");
  const path = requestedPath(url);
  if (tickets.length !== 1 || path === null) return errorResponse(400, "PATH_REQUIRED");

  const claims = verifyDownloadTicket(
    tickets[0],
    path,
    dependencies.controlPlaneKey ?? controlPlaneKeyFromEnv()
  );
  if (!claims) return downloadTicketInvalid();

  // Only the app mints this ticket, and only from the owner's first-party login
  // of this tenant and cell. Anything else is refused whatever its MAC says.
  const caller = ticketCaller(claims, "media-download", (login) => login.firstParty);
  return serveDownloadForLogin(request, path, caller, key, config, dependencies);
}

/**
 * The agent branch of the download route. The cell made the ticket for this exact path with
 * the key that the gateway sent it for one login. It is checked without a login lookup, a rate
 * limit or a cell request first; then the login ends it as it ends a browser's ticket.
 */
async function serveAgentTicket(
  request: Request,
  url: URL,
  ticket: string,
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies
): Promise<Response> {
  const path = requestedPath(url);
  if (path === null) return errorResponse(400, "PATH_REQUIRED");
  const claims = verifyCloudDownloadTicket(ticket, path, key);
  if (!claims) return downloadTicketInvalid();
  // An agent's login is a third-party login, so any client's current login will do.
  const caller = ticketCaller(claims, "agent-download", () => true);
  return serveDownloadForLogin(request, path, caller, key, config, dependencies);
}

function downloadTicketInvalid(): Response {
  return errorResponse(401, "DOWNLOAD_TICKET_INVALID");
}

/** What a verified ticket of either kind may use: the login it names, on that login's own cell. */
function ticketCaller(
  claims: DownloadTicketClaims,
  budget: "media-download" | "agent-download",
  acceptsClient: (login: ActiveCloudOAuthLogin) => boolean
): DownloadCaller {
  return {
    cellId: claims.cellId,
    tenantId: claims.tenantId,
    // Its own identity, so a long download never spends the Home channel's MCP bucket or slots, and
    // agents that download never take the slots of the owner who watches in the browser.
    identityKey: `${claims.tenantId}:${budget}`,
    selector: { familyId: claims.familyId, grantId: claims.grantId },
    accepts: (login) =>
      acceptsClient(login) && login.tenantId === claims.tenantId && login.cellId === claims.cellId,
    refuse: downloadTicketInvalid,
    ticket: true,
  };
}

type DownloadCaller = {
  tenantId: string;
  cellId: string;
  identityKey: string;
  selector: { familyId: string; grantId: string };
  /** Whether the login, as it is now, is the one this credential may use. */
  accepts(login: ActiveCloudOAuthLogin): boolean;
  refuse(): Response;
} & (
  | {
      /** A ticket of either kind: the stream counts in the media pool and is served as a download. */
      ticket: true;
    }
  | {
      ticket?: undefined;
      /** When the request arrived: its wait for a shared slot counts from then. */
      arrivedAt: number;
    }
);

/**
 * What every download credential shares once the caller is identified: a selected
 * cell, the identity's rate limit and slot, the login as it is now, the cell's
 * state, and the relay with the slot held until the body ends. One function, so
 * the OAuth and ticket branches cannot drift apart.
 */
async function serveDownloadForLogin(
  request: Request,
  path: string,
  caller: DownloadCaller,
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies
): Promise<Response> {
  const findLogin = dependencies.findLogin ?? findCloudOAuthLogin;
  const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;

  if (!cloudUploadEnabled(config, caller.cellId)) return errorResponse(404, "NOT_FOUND");
  if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.mcpIdentity, caller.identityKey))) {
    return errorResponse(429, "RATE_LIMITED");
  }
  let release: (() => void) | null;
  if (caller.ticket) {
    release = acquirePoolSlot(
      caller.identityKey,
      mediaDownloadPool,
      dependencies.maxMediaDownloads ?? cloudMediaDownloadLimit()
    );
    if (!release) {
      return Response.json(
        { error: "RATE_LIMITED" },
        {
          status: 429,
          headers: { ...CACHE_HEADERS, "retry-after": String(MEDIA_POOL_RETRY_AFTER_SECONDS) },
        }
      );
    }
    // The media pool counts this stream from here, so it gives its place in the server back.
    dependencies.serverSlot?.release();
  } else {
    const slot = cloudCallSlot({
      app: caller.identityKey,
      tenantId: caller.tenantId,
      signal: request.signal,
      arrivedAt: caller.arrivedAt,
      server: dependencies.serverSlot,
    });
    const outcome = await slot.take();
    if (outcome !== "taken") return withoutSlot(outcome);
    release = slot.release;
  }
  try {
    // The slot stays held until the lookup ends, also when the caller leaves: a customer's downloads
    // then never have more lookups running than slots.
    const login = await findLogin(caller.selector, config.acceptedResources);
    if (request.signal.aborted) {
      release();
      return callerLeft();
    }
    if (!login || !caller.accepts(login)) {
      release();
      return caller.refuse();
    }
    // The stored state is read here, not the eventually consistent `ready`.
    if (login.cellDesiredState !== "running" && login.cellDesiredState !== "read_only") {
      release();
      return errorResponse(503, "CELL_NOT_READY");
    }
    const unaddressable = refuseUnaddressableCell(login);
    if (unaddressable) {
      release();
      return unaddressable;
    }
    return releaseConcurrencyWhenBodyEnds(
      await relayDownloadFromCell(request, login, path, key, config, dependencies, {
        ticket: caller.ticket,
      }),
      release
    );
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * What every answer to a ticket carries. The headers are for a browser, and do an
 * agent no harm: the browser may not guess a type for the owner's file, the ticket
 * in the address it came from never leaves in a Referer, and a sandboxed document
 * runs with none of this origin's rights.
 */
function forTicket(response: Response): Response {
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("referrer-policy", "no-referrer");
  response.headers.set("content-security-policy", "sandbox");
  return response;
}

// RFC 6838 top-level types that a browser's media element plays in place. Any other
// original (HTML, SVG, PDF) downloads, so the browser never opens it in a page of this origin.
const IN_PLACE_TOP_LEVEL_TYPES = new Set(["audio", "video"]);

/** The cell's disposition for audio and video; for everything else, its filename under `attachment`. */
function browserDisposition(contentType: string | null, disposition: string | null): string | null {
  const [topLevel, subtype] = (contentType ?? "").split(";")[0].trim().toLowerCase().split("/");
  if (IN_PLACE_TOP_LEVEL_TYPES.has(topLevel) && subtype) return disposition;
  if (disposition === null) return "attachment";
  const [type, ...parameters] = disposition.split(";");
  return type.trim().toLowerCase() === "attachment"
    ? disposition
    : ["attachment", ...parameters].join(";");
}

async function relayDownloadFromCell(
  request: Request,
  login: ActiveCloudOAuthLogin,
  path: string,
  key: KeyObject,
  config: ExomemCloudConfig,
  dependencies: CloudGatewayDependencies,
  options: { ticket?: boolean } = {}
): Promise<Response> {
  const fetchCell = dependencies.fetchCell ?? defaultFetchCell;
  const origin = cellOriginFor(dependencies, login);
  // The caller's token and headers never reach the cell: only the cell bearer,
  // a proof bound to this path, and the caller's Range.
  const headers = new Headers({
    "accept-encoding": "identity",
    authorization: `Bearer ${deriveCloudCellBearer(config.cellTokenKey, login.cellId)}`,
    "x-request-id": randomUUID(),
  });
  setRenamed(
    headers,
    CLOUD_ORIGIN_HEADER,
    await signCloudOriginProof(login, key, { purpose: "download", path })
  );
  const range = request.headers.get("range");
  if (range !== null) headers.set("range", range);

  let upstream: Response;
  try {
    upstream = await fetchCell(
      `${origin}${CLOUD_DOWNLOAD_PATH}?${new URLSearchParams({ path })}`,
      // A redirect is never followed: the cell has no reason to send one.
      {
        method: "GET",
        headers,
        redirect: "manual",
        signal: request.signal,
        dispatcher: (dependencies.upstream ?? gatewayCloudUpstream()).dispatcher,
      } as RequestInit
    );
  } catch (error) {
    if (isCellHeadersTimeout(error)) return errorResponse(504, "CELL_TIMEOUT");
    return errorResponse(503, "CELL_NOT_READY");
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  // The cell refuses a bad proof or bearer with 401; to the caller that is a gateway fault, not its token.
  if (upstream.status === 401) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_AUTH_MISMATCH");
  }
  const relayed = new Headers({ "cache-control": "no-store" });
  for (const name of RELAYED_DOWNLOAD_HEADERS) {
    if (typeof name === "string") {
      const value = upstream.headers.get(name);
      if (value !== null) relayed.set(name, value);
      continue;
    }
    const value = readRenamed(upstream.headers, name);
    // The two spellings of one header with different values is a malformed
    // cell answer, refused like any other bad value from it.
    if (value === RENAMED_HEADER_CONFLICT) {
      await upstream.body?.cancel().catch(() => undefined);
      return errorResponse(502, "CELL_ANSWER_INVALID");
    }
    if (value !== null) setRenamed(relayed, name, value);
  }
  if (options.ticket) {
    const disposition = browserDisposition(
      relayed.get("content-type"),
      relayed.get("content-disposition")
    );
    if (disposition !== null) relayed.set("content-disposition", disposition);
  }
  return new Response(upstream.body, { status: upstream.status, headers: relayed });
}

/**
 * Design D6's discovery pass-through (add-cloud-service-credentials): an
 * authenticated caller — OAuth token or service credential — receives the
 * bytes its own cell serves at `/.well-known/exomem-cell`, byte for byte.
 * Every check below runs before the cell is contacted, in the MCP route's
 * order; the credential selects the cell exactly as it does there, so a
 * caller can never read another tenant's discovery document.
 */
export async function handleCloudDiscoveryRequest(
  request: Request,
  dependencies: CloudGatewayDependencies = {}
): Promise<Response> {
  const arrivedAt = Date.now();
  const config = dependencies.config ?? loadExomemCloudConfig();
  const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;

  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { ...CACHE_HEADERS, allow: "GET" } });
  }
  if (hasForbiddenGatewayHeaders(request.headers)) {
    return errorResponse(400, "HOSTED_SELECTOR_REJECTED");
  }

  // The shared admission helper (review B4) — this route, like the MCP route,
  // admits both credential kinds.
  const admitted = await authenticateCloudBearer(request, dependencies, config, {
    serviceCredentials: true,
  });
  if ("response" in admitted) return admitted.response;
  let { access } = admitted;
  // The same cell revalidation the MCP route runs before building a URL.
  const refuseCell = (cell: ActiveCloudOAuthAccessToken) =>
    cellServes(cell) ? refuseUnaddressableCell(cell) : errorResponse(503, "CELL_NOT_READY");
  const refused = refuseCell(access);
  if (refused) return refused;
  const identityKey = `${access.tenantId}:${access.clientId}`;
  if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.mcpIdentity, identityKey))) {
    return errorResponse(429, "RATE_LIMITED");
  }
  const slot = cloudCallSlot({
    app: identityKey,
    tenantId: access.tenantId,
    signal: request.signal,
    arrivedAt,
    server: dependencies.serverSlot,
  });
  const outcome = await slot.take();
  if (outcome !== "taken") return withoutSlot(outcome);
  try {
    if (slot.waited()) {
      const still = await authenticateCloudBearer(request, dependencies, config, {
        serviceCredentials: true,
      });
      if ("response" in still) return still.response;
      if (request.signal.aborted) return callerLeft();
      const refusedNow = refuseCell(still.access);
      if (refusedNow) return refusedNow;
      access = still.access;
    }
    return await relayDiscoveryFromCell(request, access, dependencies);
  } finally {
    slot.release();
  }
}

async function relayDiscoveryFromCell(
  request: Request,
  access: ActiveCloudOAuthAccessToken,
  dependencies: CloudGatewayDependencies
): Promise<Response> {
  const fetchCell = dependencies.fetchCell ?? defaultFetchCell;
  const origin = cellOriginFor(dependencies, access);
  // The cell's discovery document is unauthenticated inside the cluster — the
  // credential check above is the boundary. No bearer, no proof and none of
  // the caller's headers reach the cell (D6).
  let upstream: Response;
  try {
    upstream = await fetchCell(new URL(CLOUD_DISCOVERY_PATH, origin).toString(), {
      method: "GET",
      headers: new Headers({ "accept-encoding": "identity", "x-request-id": randomUUID() }),
      redirect: "manual",
      signal: request.signal,
      dispatcher: (dependencies.upstream ?? gatewayCloudUpstream()).dispatcher,
    } as RequestInit);
  } catch (error) {
    if (isCellHeadersTimeout(error)) return errorResponse(504, "CELL_TIMEOUT");
    return errorResponse(503, "CELL_NOT_READY");
  }
  if (upstream.status !== 200) {
    await upstream.body?.cancel().catch(() => undefined);
    return errorResponse(502, "CELL_ANSWER_INVALID");
  }
  const body = await readCellDiscoveryBody(upstream);
  if (body === null) return errorResponse(502, "CELL_ANSWER_INVALID");
  const headers = new Headers(CACHE_HEADERS);
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  return new Response(body, { status: 200, headers });
}

/** The cell's discovery document under the D6 cap, or null when it is larger. */
async function readCellDiscoveryBody(upstream: Response): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!upstream.body) return new Uint8Array(0);
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_CLOUD_DISCOVERY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    return new Uint8Array(Buffer.concat(chunks));
  } catch {
    return null;
  }
}
