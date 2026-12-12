import { NextResponse } from "next/server";
import { appOriginOnHost } from "../exomem/product-site";
import { buildAuthorizationServerMetadata, type OAuthPath } from "./oauth";
import { genericClientLaneEnabled } from "./oauth-store";
import { exomemPublicBaseUrlFromEnv } from "./public-origin";

/**
 * The RFC 8414 document for the issuer at `path` on the request's app origin. A client discards
 * metadata whose issuer differs from the one it fetched it under (RFC 8414 §3.3), so each
 * well-known address names the issuer it is derived from: the host's app origin and its path.
 * Each app origin answers with its own issuer, so the company and product issuers both stay valid
 * while the web app and the gateway switch at different times, and after. Tokens are opaque, the
 * token, register and revoke routes answer on both hosts and both paths, and authorize sends a
 * browser on another host to the base origin.
 */
export async function authorizationServerMetadataResponse(
  request: Request,
  path: OAuthPath
): Promise<NextResponse> {
  const issuerOrigin = appOriginOnHost(request.headers.get("host"), exomemPublicBaseUrlFromEnv());
  // Lane state that cannot be read is not advertised. The rest of the document
  // needs no database, so it is still served.
  const registrationEnabled = await genericClientLaneEnabled().catch(() => false);
  return NextResponse.json(
    buildAuthorizationServerMetadata(issuerOrigin, { registrationEnabled, path }),
    { headers: { "cache-control": "no-store" } }
  );
}
