// The OAuth endpoint paths. They hold no Node imports, so the consent page can post to them.

/** The issuer path that discovery names for a new connection. */
export const OAUTH_PATH = "/api/evermatter/oauth";

/**
 * The issuer path from before the Evermatter name. Its endpoints and metadata keep serving,
 * because a connection keeps the issuer and token endpoint it discovered; removing them would
 * sign those connections out.
 */
export const LEGACY_OAUTH_PATH = "/api/exomem/oauth";

export type OAuthPath = typeof OAUTH_PATH | typeof LEGACY_OAUTH_PATH;
