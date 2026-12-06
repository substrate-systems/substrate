import { appOriginOnHost } from "../exomem/product-site";
import { LEGACY_OAUTH_PATH, OAUTH_PATH, type OAuthPath } from "../exomem/oauth-paths";
import { executeExomemSql } from "./db";
import { exomemPublicBaseUrlFromEnv } from "./public-origin";

/** The routes whose legacy use decides when the legacy path retires. */
export type LegacyTrackedRoute = "authorize" | "token" | "register" | "revoke";

/**
 * The issuer path a request arrived on. The Evermatter routes re-export the legacy handlers, so a
 * handler learns its path from the request.
 */
export function oauthPathOf(request: Request): OAuthPath {
  return new URL(request.url).pathname.startsWith(`${LEGACY_OAUTH_PATH}/`)
    ? LEGACY_OAUTH_PATH
    : OAUTH_PATH;
}

/**
 * Records a call to a legacy endpoint: the evidence that retires the legacy path (migration 0112).
 * The update moves last_seen_at at most once an hour, so it locks no row on most calls. A failed
 * write never fails the OAuth request; the request is what the person needs.
 */
export async function recordLegacyOAuthPathUse(
  request: Request,
  route: LegacyTrackedRoute
): Promise<void> {
  if (oauthPathOf(request) !== LEGACY_OAUTH_PATH) return;
  const appOrigin = appOriginOnHost(request.headers.get("host"), exomemPublicBaseUrlFromEnv());
  try {
    await executeExomemSql`
      /* exomem:record-legacy-oauth-path-use */
      WITH moved AS (
        UPDATE exomem_oauth_legacy_path_use
        SET last_seen_at = now()
        WHERE app_origin = ${appOrigin} AND route = ${route}
          AND last_seen_at < now() - interval '1 hour'
        RETURNING 1
      )
      INSERT INTO exomem_oauth_legacy_path_use (app_origin, route)
      SELECT ${appOrigin}, ${route}
      WHERE NOT EXISTS (SELECT 1 FROM moved)
      ON CONFLICT (app_origin, route) DO NOTHING
    `;
  } catch (error) {
    console.warn("exomem_oauth_legacy_path_use_unrecorded", {
      route,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
