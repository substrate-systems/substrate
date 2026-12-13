/**
 * `GET /api/exomem/cloud/download?path=...`: a signed-in owner's link to one stored
 * original (add-cloud-media-access). The bytes never pass through this app. The
 * route checks the browser session, picks the cell from the session alone, and
 * answers 302 to the gateway's `/download` with a ticket for exactly this path.
 * The ticket is short-lived (fifteen minutes unless configured): a link only
 * downloads, and a ticket in an address works as a bearer for its path until it ends.
 */

import { CLOUD_DOWNLOAD_PATH } from "../../exomem-gateway/cloud-origin";
import { controlPlaneKeyFromEnv } from "./security";
import { cloudDownloadPath, cloudDownloadReturnPath } from "../exomem/cloud-download-return";
import { loadExomemCloudResource, type EnvironmentSource } from "./cloud-config";
import {
  downloadTicketLifetimeSeconds,
  signDownloadTicket,
  verifyDownloadTicket,
} from "./cloud-download-ticket";
import { executeExomemSql as sql } from "./db";
import { openHomeLoginForTicket, servingCell } from "./cloud-home-mcp";
import { ExomemHostedError, exomemErrors } from "./errors";
import { PRIVATE_NO_STORE_HEADERS } from "./http";
import { safeErrorResponse } from "./next-error-response";
import { exomemPageUrl, signInAppOrigin, signInHostMoveTarget } from "./public-origin";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import { resolveExomemSession, type ExomemSessionContext } from "./sessions";
import {
  clearSignInReturnCookieHeader,
  requestHasSignInReturn,
  signInReturnCookieHeader,
} from "./sign-in-return-cookie";

export type CloudMediaDownloadDependencies = { env?: EnvironmentSource };

const unavailableCell = (reason: string) =>
  new ExomemHostedError({
    code: reason,
    status: 503,
    message: "your stored files cannot be reached right now",
    retryable: reason === "CELL_NOT_READY",
  });

/**
 * A GET carries no CSRF header, and the session cookie is `SameSite=Lax`, so a
 * link on another site could still send it with a top-level navigation. The
 * browser's own request metadata says where the request began: this site's own
 * pages (`same-origin`) and a typed address or bookmark (`none`) may ask, and so
 * may a link that the owner follows from another site (a web chat client shows
 * one), which is a navigation of a document from `same-site` or `cross-site`.
 * That request cannot read the answer: it only navigates to the gateway, which
 * serves an attachment under a sandbox policy. Every other request from another
 * origin (an image, a script, a fetch, a frame) is refused. A browser too old to
 * send `Sec-Fetch-Site` still sends `Origin` on a cross-origin request, so that is
 * read when the metadata is absent. The four `Sec-Fetch-Site` values are the Fetch
 * Metadata specification's closed set.
 */
function assertOwnBrowserRequest(request: Request): void {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) {
    if (site === "same-origin" || site === "none") return;
    const navigatesToDocument =
      (site === "cross-site" || site === "same-site") &&
      request.headers.get("sec-fetch-mode") === "navigate" &&
      request.headers.get("sec-fetch-dest") === "document";
    if (!navigatesToDocument) throw exomemErrors.csrfRejected();
    return;
  }
  const origin = request.headers.get("origin");
  if (origin === null) return;
  const host = request.headers.get("host");
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    throw exomemErrors.csrfRejected();
  }
  if (host === null || originHost !== host.toLowerCase()) throw exomemErrors.csrfRejected();
}

function respondError(error: unknown): Response {
  const response = safeErrorResponse(error);
  for (const [name, value] of Object.entries(PRIVATE_NO_STORE_HEADERS)) {
    response.headers.set(name, value);
  }
  return response;
}

export async function handleCloudMediaDownloadRequest(
  request: Request,
  dependencies: CloudMediaDownloadDependencies = {}
): Promise<Response> {
  try {
    const env = dependencies.env ?? process.env;
    // The session cookie is host-only where sign-in serves, so that host — never the
    // product site's own while the two differ — takes every move and the sign-in below.
    const signInOrigin = signInAppOrigin(env);
    const url = new URL(request.url);
    // The session cookie is host-only and a link in a chat history outlives a host move.
    const move = signInHostMoveTarget(request, url, env);
    if (move) {
      return new Response(null, {
        status: 307,
        headers: {
          ...PRIVATE_NO_STORE_HEADERS,
          location: move.toString(),
        },
      });
    }

    assertOwnBrowserRequest(request);
    let session: ExomemSessionContext;
    try {
      session = await resolveExomemSession(request);
    } catch (error) {
      // A clicked link is a top-level navigation, so a signed-out person lands on
      // sign-in instead of a JSON error; every other request keeps the bare 401.
      if (
        !(error instanceof ExomemHostedError) ||
        error.code !== "EXOMEM_SESSION_INVALID" ||
        request.headers.get("sec-fetch-mode") !== "navigate"
      ) {
        throw error;
      }
      const signIn = exomemPageUrl(signInOrigin, "/exomem/sign-in", env);
      // The download link survives the detour server-side, in the sign-in return
      // cookies — never in the sign-in address, which the page document would carry
      // (sign-in-return-cookie.ts). The request's own path is admitted and rebuilt, so
      // only `path` survives — never a ticket or another parameter — and the redirect
      // itself names a bare sign-in.
      const downloadReturn = cloudDownloadReturnPath(`${url.pathname}${url.search}`);
      const headers = new Headers(PRIVATE_NO_STORE_HEADERS);
      headers.set("location", signIn.toString());
      // Nothing stored — no usable path, or one whose cookie would not fit — still expires
      // an older return: a return that cannot be honoured must never outlive this detour.
      const stored = downloadReturn !== null ? signInReturnCookieHeader(downloadReturn) : null;
      headers.append("set-cookie", stored ?? clearSignInReturnCookieHeader());
      return new Response(null, { status: 302, headers });
    }
    // A reviewer's session is a provider's short window onto a sample account: no stored files leave through it.
    if (session.reviewerCredentialId) throw exomemErrors.entitlementDenied();

    const path = cloudDownloadPath(url);
    if (path === null) throw exomemErrors.invalidRequest();

    if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.ownerMediaTicketTenant, session.tenantId))) {
      throw exomemErrors.rateLimited();
    }
    // The cell is the session tenant's own, read from the database; nothing in the request names one.
    const cell = await servingCell(session);
    if (cell.state !== "serving") throw unavailableCell(cell.reason);

    const { mcpUrl, acceptedResources } = loadExomemCloudResource(dependencies.env);
    const lifetimeSeconds = downloadTicketLifetimeSeconds(dependencies.env);
    const login = await openHomeLoginForTicket(session, mcpUrl, acceptedResources, lifetimeSeconds);
    if ("refused" in login) {
      throw login.refused === "ACCOUNT_ACCESS_CLOSED"
        ? exomemErrors.entitlementDenied()
        : unavailableCell(login.refused);
    }

    const key = controlPlaneKeyFromEnv();
    const ticket = signDownloadTicket(
      {
        tenantId: session.tenantId,
        cellId: cell.cellId,
        familyId: login.familyId,
        grantId: login.grantId,
        path,
      },
      key,
      { lifetimeSeconds }
    );
    // The gateway serves a ticket only with its stored row, so the row exists before the
    // redirect. Its key is read back from the signed ticket, so it is what the gateway looks up.
    const signed = verifyDownloadTicket(ticket, path, key, { lifetimeSeconds });
    if (!signed) throw exomemErrors.invalidRequest();
    await sql`
      /* exomem:store-download-ticket */
      INSERT INTO exomem_cloud_download_tickets (family_id, path_sha256, expires_at)
      VALUES (
        ${signed.familyId}::uuid, ${signed.pathSha256},
        to_timestamp(${signed.expiresAt}::double precision)
      )
      ON CONFLICT (family_id, path_sha256, expires_at) DO NOTHING
    `;
    const location = new URL(CLOUD_DOWNLOAD_PATH, mcpUrl);
    location.search = new URLSearchParams({ path, ticket }).toString();
    const headers = new Headers(PRIVATE_NO_STORE_HEADERS);
    // The gateway address carries the ticket; no page it opens may learn it.
    headers.set("referrer-policy", "no-referrer");
    headers.set("location", location.toString());
    // A return the browser still carries is spent once the download serves: the
    // existing-session redirect cannot expire it (a page render carries no Set-Cookie),
    // so the route the return leads back to does.
    if (requestHasSignInReturn(request)) {
      headers.append("set-cookie", clearSignInReturnCookieHeader());
    }
    return new Response(null, { status: 302, headers });
  } catch (error) {
    return respondError(error);
  }
}
