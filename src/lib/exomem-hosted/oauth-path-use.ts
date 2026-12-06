import { after } from "next/server";
import { appOriginOnHost } from "../exomem/product-site";
import { LEGACY_OAUTH_PATH, OAUTH_PATH, type OAuthPath } from "../exomem/oauth-paths";
import { executeExomemSql } from "./db";
import { exomemPublicBaseUrlFromEnv } from "./public-origin";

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
 * Records that the legacy token endpoint issued tokens: the evidence that retires the legacy path
 * (migration 0113). Only a successful token call counts, because only a live connection can make
 * one; revoke answers anyone, and any visitor can drive authorize or register. The write runs
 * after the response, so a slow database never delays tokens whose refresh already rotated, and a
 * failed write only logs.
 */
export async function recordLegacyTokenUse(request: Request): Promise<void> {
  if (oauthPathOf(request) !== LEGACY_OAUTH_PATH) return;
  const host = request.headers.get("host");
  const work = async (): Promise<void> => {
    try {
      // Resolved inside the guard: a throw here must never cost the response its rotated tokens.
      const appOrigin = appOriginOnHost(host, exomemPublicBaseUrlFromEnv());
      // last_seen_at moves at most once an hour, so most calls write nothing.
      await executeExomemSql`
        /* exomem:record-legacy-token-use */
        WITH moved AS (
          UPDATE exomem_oauth_legacy_token_use
          SET last_seen_at = now()
          WHERE app_origin = ${appOrigin} AND last_seen_at < now() - interval '1 hour'
          RETURNING 1
        )
        INSERT INTO exomem_oauth_legacy_token_use (app_origin)
        SELECT ${appOrigin}
        WHERE NOT EXISTS (SELECT 1 FROM moved)
        ON CONFLICT (app_origin) DO NOTHING
      `;
    } catch (error) {
      console.warn("exomem_oauth_legacy_token_use_unrecorded", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  };
  try {
    after(work);
  } catch {
    // Outside a request (a script or a test) no response waits, so the work runs now.
    await work();
  }
}
